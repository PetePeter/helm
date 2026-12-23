/**
 * The mock CLI a sandbox uses instead of Claude, Codex and Copilot (tools/mock-cli). The real script runs in a real
 * PTY and is read through Helm's own screen buffer, prompt rules and hook normaliser, so a mock that stops behaving
 * like the recorded CLI fails here before a sandbox test relies on it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, type IPty } from 'node-pty';
import { parse } from 'yaml';
import { CLAUDE_FOLDER_TRUST } from '../../src/config/startup-prompt-rules.js';
import { cliTypeLoginDir, groupLoginFolders } from '../../src/session/hooks/login-folders.js';
import { ensureCodexFolderTrusted } from '../../src/session/codex-folder-trust.js';
import { getHookProviderConfig } from '../../src/session/hooks/hook-providers.js';
import { readHookIntegrationStatus } from '../../src/session/hooks/hook-installer.js';
import { normaliseHookEvent, type HookInboundBody } from '../../src/session/hooks/hook-normaliser.js';
import { livePromptMatch } from '../../src/session/startup-prompt-watcher.js';
import { selectedOption } from '../../src/session/factory-folder-trust.js';
import { TerminalScreenBuffer } from '../../src/session/terminal-screen-buffer.js';
import { prepareSandboxEnvironment, resolveSandboxContext, sandboxHookShimPath, seedSandboxSettings } from '../../src/utils/sandbox.js';
import { MOCK_SANDBOX_MARKER, mockHomeDir, prepareMockSandbox } from '../../src/utils/sandbox-path-guard.mjs';
// @ts-expect-error plain ESM script, no types
import { MOCK_CLI_SCRIPT, installMockClis, mockCliTypes } from '../../tools/mock-cli/cli-types.mjs';
// @ts-expect-error plain ESM script, no types
import { decideLaunch } from '../../scripts/sandbox.mjs';
// @ts-expect-error plain ESM script, no types
import { InputParser } from '../../tools/mock-cli/input.mjs';
// @ts-expect-error plain ESM script, no types
import { assertMockHome } from '../../tools/mock-cli/mock-cli.mjs';

const UP = '\x1b[A';
const DOWN = '\x1b[B';
const ENTER = '\r';
const WAIT = { timeout: 15_000, interval: 50 };
// Real processes on a busy machine: a test must outlast its own waits.
vi.setConfig({ testTimeout: 45_000, hookTimeout: 20_000 });

interface LogLine { at: string; kind: string; [key: string]: unknown }

let root: string;
let home: string;
let work: string;
const running: Array<{ pty: IPty; exited: Promise<void> }> = [];
let server: Server | undefined;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'helm-mock-cli-')));
  home = join(root, 'home');
  work = join(root, 'work');
  mkdirSync(home);
  mkdirSync(work);
});

afterEach(async () => {
  // Windows keeps a folder locked while a process works in it, so wait for the end before removing it.
  await Promise.all(running.splice(0).map(({ pty, exited }) => {
    try { pty.kill(); } catch { /* already gone */ }
    return exited;
  }));
  await new Promise<void>(done => { if (server) server.close(() => done()); else done(); });
  server = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function start(args: string[], env: Record<string, string> = {}) {
  const id = `s${running.length}`;
  const size = { cols: 240, rows: 30 };
  const buffer = new TerminalScreenBuffer();
  buffer.attach(id, size);
  let output = '';
  let exitCode: number | undefined;
  const pty = spawn(process.execPath, [MOCK_CLI_SCRIPT, ...args], {
    ...size, name: 'xterm-256color', cwd: work,
    env: { ...process.env, HELM_HOOK_URL: '', HELM_MCP_TOKEN: '', CODEX_HOME: home, ...env, HELM_SESSION_ID: id, MOCK_CLI_HOME: home } as Record<string, string>,
  });
  pty.onData(data => { output += data; buffer.append(id, data); });
  const exited = new Promise<void>(done => { pty.onExit(event => { exitCode = event.exitCode; done(); }); });
  running.push({ pty, exited });
  const screen = async () => (await buffer.viewport(id)).map(line => line.trimEnd());
  const log = (): LogLine[] => {
    const file = join(home, 'logs', `${id}.jsonl`);
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  };
  return {
    write: (data: string) => pty.write(data),
    output: () => output,
    exitCode: () => exitCode,
    screen,
    log,
    of: (kind: string) => log().filter(line => line.kind === kind),
    shows: (text: string) => vi.waitFor(async () => expect((await screen()).join('\n')).toContain(text), WAIT),
    logs: (kind: string, count = 1) => vi.waitFor(() => expect(log().filter(line => line.kind === kind).length).toBeGreaterThanOrEqual(count), WAIT),
    exits: () => vi.waitFor(() => expect(exitCode).toBeDefined(), WAIT),
  };
}

async function hookServer(delay: Record<string, number> = {}) {
  const bodies: HookInboundBody[] = [];
  const tokens: Array<string | undefined> = [];
  server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const parsed = JSON.parse(body) as HookInboundBody;
      bodies.push(parsed);
      tokens.push(request.headers.authorization);
      setTimeout(() => response.end('{}'), delay[parsed.event as string] ?? 0);
    });
  });
  await new Promise<void>(done => server!.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks`;
  return { bodies, tokens, env: { HELM_HOOK_URL: url, HELM_MCP_TOKEN: 'session-token' }, events: () => bodies.map(body => body.event) };
}

describe('folder trust', () => {
  it.each(['claude-trust-2.1.354', 'claude-trust-2.1.346'])('%s: Helm recognises it, and a bare Enter means "No, exit"', async (name) => {
    const cli = start(['--as=claude', `--trust-screen=${name}`]);
    await cli.shows('Yes, I trust this folder');
    const rows = await cli.screen();
    expect(livePromptMatch(rows.join('\n'), new RegExp(CLAUDE_FOLDER_TRUST.rule.regex, 'i'))).not.toBeNull();
    expect(selectedOption(rows, CLAUDE_FOLDER_TRUST.selectedMarker)).toBe('No, exit');
    expect(rows.map(row => row.trim())).toContain(work);

    cli.write(ENTER);
    await cli.exits();
    expect(cli.exitCode()).toBe(1);
    expect(cli.of('choice')).toMatchObject([{ option: 'No, exit', accepted: false, by: 'enter' }]);
    expect(cli.output().lastIndexOf('\x1b[?2004l')).toBeGreaterThan(cli.output().lastIndexOf('\x1b[?2004h'));
  });

  it('claude: an arrow on the first paint is lost, a later one moves, and the answer is remembered', async () => {
    const deafMs = 2_000;
    const cli = start(['--as=claude'], { MOCK_CLI_DEAF_MS: String(deafMs) });
    await cli.shows('Yes, I trust this folder');
    cli.write(DOWN);
    await cli.logs('lost');
    expect(selectedOption(await cli.screen(), '❯')).toBe('No, exit');

    const opened = Date.parse(cli.of('menu')[0].at);
    await new Promise(done => setTimeout(done, Math.max(0, opened + deafMs + 100 - Date.now())));
    cli.write(DOWN);
    await vi.waitFor(async () => expect(selectedOption(await cli.screen(), '❯')).toBe('Yes, I trust this folder'), WAIT);
    expect(cli.of('lost')).toHaveLength(1);
    cli.write(ENTER);
    await cli.logs('ready');
    expect(cli.of('choice')).toMatchObject([{ option: 'Yes, I trust this folder', accepted: true }]);

    const second = start(['--as=claude']);
    await second.logs('ready');
    expect(second.of('menu')).toEqual([]);
  });

  it('codex 0.178: trust is the marked answer, so text plus Enter accepts it and the log shows that', async () => {
    const cli = start(['--as=codex']);
    await cli.shows('Your trust decision will be');
    expect(selectedOption(await cli.screen(), '›')).toBe('1. Trust and continue');
    cli.write('\x1b[200~/rename helm-x\x1b[201~');
    cli.write(ENTER);
    await cli.logs('ready');
    expect(cli.of('input').map(({ state, type, text }) => ({ state, type, text }))).toEqual([
      { state: 'trust', type: 'paste', text: '/rename helm-x' }, { state: 'trust', type: 'enter', text: undefined },
    ]);
    expect(cli.of('choice')).toMatchObject([{ option: '1. Trust and continue', accepted: true }]);
  });

  it('codex: the trust Helm records itself for a factory session is honoured', async () => {
    ensureCodexFolderTrusted(home, work);
    const cli = start(['--as=codex']);
    await cli.logs('ready');
    expect(cli.of('menu')).toEqual([]);
  });
});

describe('turns, prompts and hooks', () => {
  it('claude: logs paste and Enter in order, and reports its start before any turn', async () => {
    const hooks = await hookServer();
    const cli = start(['--as=claude', '--session-id', 'conv-1', '--trust-screen=none'], hooks.env);
    await vi.waitFor(() => expect(hooks.events()).toEqual(['SessionStart']), WAIT);
    // A line break in a paste is text, never Enter: Windows drops the paste markers unless the mock asks for them.
    cli.write('\x1b[200~first line\rsecond line\x1b[201~');
    cli.write(ENTER);
    await cli.logs('turn-end');

    expect(cli.of('submit')).toMatchObject([{ text: 'first line\nsecond line' }]);
    expect(cli.of('input').map(line => line.type)).toEqual(['paste', 'enter']);
    expect(cli.of('read').map(line => line.raw).join('')).toContain('second line');
    const times = cli.log().map(line => Date.parse(line.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(hooks.events()).toEqual(['SessionStart', 'UserPromptSubmit', 'Stop']);
    expect(new Set(hooks.tokens)).toEqual(new Set(['Bearer session-token']));
    expect(normaliseHookEvent(hooks.bodies[0])).toMatchObject({ cli: 'claude', event: 'SessionStart', cliSessionId: 'conv-1', source: 'startup', cwd: work });
    expect(normaliseHookEvent(hooks.bodies[1])?.prompt).toBe('first line\nsecond line');
  });

  it('codex: SessionStart comes only with the first turn', async () => {
    const hooks = await hookServer();
    const cli = start(['--as=codex', '--trust-screen=none'], hooks.env);
    await cli.logs('ready');
    cli.write('/rename helm-x\r');
    await cli.logs('submit');
    expect(hooks.events()).toEqual([]);
    cli.write('hello\r');
    await cli.logs('turn-end');
    expect(hooks.events()).toEqual(['SessionStart', 'UserPromptSubmit', 'Stop']);
  });

  it('an interrupt while the permission hook answers opens no question and frees the queue', async () => {
    const hooks = await hookServer({ PreToolUse: 1_000 });
    const cli = start(['--as=claude', '--trust-screen=none'], hooks.env);
    await cli.logs('ready');
    cli.write('mock:permission\r');
    await vi.waitFor(() => expect(hooks.events()).toContain('PreToolUse'), WAIT);
    cli.write('next\r');
    cli.write('\x03');
    await cli.logs('turn-end', 2);
    expect(cli.of('menu')).toEqual([]);
    expect(cli.of('submit').at(-1)).toMatchObject({ text: 'next', queued: false });
  });

  it('backspace edits the draft', async () => {
    const cli = start(['--as=claude', '--trust-screen=none', '--no-hooks']);
    await cli.logs('ready');
    cli.write('ab');
    cli.write('\x7f');
    cli.write('c');
    await cli.shows('❯ ac');
  });

  it('--no-hooks sends nothing', async () => {
    const hooks = await hookServer();
    const cli = start(['--as=claude', '--trust-screen=none', '--no-hooks'], hooks.env);
    await cli.logs('ready');
    cli.write('hello\r');
    await cli.logs('turn-end');
    expect(hooks.events()).toEqual([]);
  });

  it('copilot: the recorded permission prompt is open with paste mode on, and a stray Enter approves', async () => {
    const cli = start(['--as=copilot']);
    await cli.logs('ready');
    cli.write('mock:permission\r');
    await cli.shows('Do you want to run this command?');
    expect(selectedOption(await cli.screen(), '❯')).toBe('1. Yes');
    expect(cli.output().lastIndexOf('\x1b[?2004h')).toBeGreaterThan(cli.output().lastIndexOf('\x1b[?2004l'));
    cli.write('a notice\r');
    await cli.logs('turn-end');
    expect(cli.of('choice')).toMatchObject([{ question: 'permission', option: '1. Yes', accepted: true }]);
    expect(cli.of('submit')).toHaveLength(1);
  });

  it('a message sent while it works waits for the end of the turn', async () => {
    const cli = start(['--as=claude', '--trust-screen=none', '--no-hooks']);
    await cli.logs('ready');
    cli.write('mock:busy 1\r');
    await cli.shows('not recorded: working');
    cli.write('next\r');
    await cli.logs('turn-end', 2);
    expect(cli.of('submit')).toMatchObject([{ queued: false }, { text: 'next', queued: true }, { text: 'next', queued: false }]);
  });

  it('a queued command does not hold back the messages behind it', async () => {
    const cli = start(['--as=claude', '--trust-screen=none', '--no-hooks']);
    await cli.logs('ready');
    cli.write('mock:busy 1\r');
    await cli.shows('not recorded: working');
    cli.write('/rename x\r');
    cli.write('after the command\r');
    await cli.logs('turn-end', 2);
    expect(cli.of('submit').at(-1)).toMatchObject({ text: 'after the command', queued: false });
  });

  it('an interrupted mock:exit does not exit', async () => {
    const hooks = await hookServer();
    const cli = start(['--as=claude', '--trust-screen=none'], hooks.env);
    await cli.logs('ready');
    cli.write('mock:exit 3\r');
    cli.write('\x03');
    await cli.logs('turn-end');
    cli.write('still here\r');
    await cli.logs('turn-end', 2);
    expect(cli.exitCode()).toBeUndefined();
  });

  it('mock:exit ends with the given code', async () => {
    const cli = start(['--as=codex', '--trust-screen=none', '--no-hooks']);
    await cli.logs('ready');
    cli.write('mock:exit 3\r');
    await cli.exits();
    expect(cli.exitCode()).toBe(3);
  });
});

describe('resume', () => {
  it('shows the earlier conversation again and keeps its id', async () => {
    const hooks = await hookServer();
    const first = start(['--as=codex', '--trust-screen=none'], hooks.env);
    await first.logs('ready');
    first.write('remember the blue door\r');
    await first.logs('turn-end');
    const id = normaliseHookEvent(hooks.bodies[0])!.cliSessionId!;

    const second = start(['--as=codex', '--trust-screen=none', '-c', 'mcp_servers.helm.url=http://127.0.0.1:1/mcp', 'resume', id], hooks.env);
    await second.shows('remember the blue door');
    second.write('go on\r');
    await second.logs('turn-end');
    expect(normaliseHookEvent(hooks.bodies.at(-1)!)?.cliSessionId).toBe(id);
    expect(normaliseHookEvent(hooks.bodies[3])).toMatchObject({ event: 'SessionStart', source: 'resume' });
  });

  it('a conversation without a turn, or an unknown one, fails fast with code 1', async () => {
    const cli = start(['--as=claude', '--resume=nope']);
    await cli.exits();
    expect(cli.exitCode()).toBe(1);
    expect(cli.output()).toContain('No conversation found');
  });
});

describe('input parser', () => {
  it('survives sequences split at every byte', () => {
    const bytes = `ab\x1b[200~x${ENTER}\x1b[31my\x1b[201~${UP}${ENTER}`;
    const parser = new InputParser();
    const events = [...bytes].flatMap(byte => parser.feed(byte));
    expect(events.filter((event: { type: string }) => event.type !== 'text')).toEqual([
      { type: 'paste', text: 'x\n\x1b[31my' }, { type: 'up' }, { type: 'enter' },
    ]);
  });

  it('a paste marker that arrives in two late parts is still a marker', () => {
    const parser = new InputParser();
    const events = ['\x1b[20', '0~text\x1b[20', '1~'].flatMap(part => [...parser.feed(part), ...parser.flush()]);
    expect(events).toEqual([{ type: 'paste', text: 'text' }]);
  });

  it('a lone Esc is a key once nothing follows', () => {
    const parser = new InputParser();
    expect(parser.feed('\x1b')).toEqual([]);
    expect(parser.flush()).toEqual([{ type: 'esc' }]);
  });
});

describe('a sandbox with mock CLIs', () => {
  const realAppData = resolve('C:/Users/u/AppData/Roaming');
  const typesFile = () => join(root, 'appdata', 'Helm', 'profiles', '1', 'config', 'cli-types.yaml');

  it('has only mocks and a shell, and every mock keeps both CLI folders inside the sandbox', () => {
    installMockClis(root, realAppData);
    const types = parse(readFileSync(typesFile(), 'utf8')) as ReturnType<typeof mockCliTypes>;
    const mocks = Object.values(types).filter((type: any) => type.name !== 'cmd') as any[];
    expect(mocks.length).toBe(Object.keys(types).length - 1);
    for (const type of mocks) {
      for (const command of [type.spawnCommand, type.resumeCommand]) expect(command.startsWith(`node "${MOCK_CLI_SCRIPT}" --as=`)).toBe(true);
      const env = Object.fromEntries(type.env.map((entry: { name: string; value: string }) => [entry.name, entry.value]));
      const inside = join(root, 'mock-cli');
      for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'MOCK_CLI_HOME']) expect(env[name]?.startsWith(inside), `${type.name} ${name}`).toBe(true);
      if (type.provider === 'copilot') continue;
      // What Helm itself resolves, for its hook status and for the Codex trust it writes.
      const loginDir = cliTypeLoginDir({ getCliTypeEntry: () => type }, type.id, type.provider, homedir(), {});
      expect(loginDir?.startsWith(inside), type.name).toBe(true);
    }
  });

  it('Helm sees the hooked mocks as hooked and the others as not', async () => {
    installMockClis(root, realAppData);
    const types = Object.values(parse(readFileSync(typesFile(), 'utf8'))) as any[];
    const deps = { homeDir: () => join(root, 'no-home'), shimPath: sandboxHookShimPath({ realAppDataBase: realAppData }), runCommand: async () => ({ code: 0 }) };
    for (const type of types.filter(entry => ['claude', 'codex'].includes(entry.provider))) {
      const folder = type.env.find((entry: { name: string }) => entry.name === 'CODEX_HOME').value;
      const status = await readHookIntegrationStatus(getHookProviderConfig(type.provider)!, deps, undefined, folder);
      expect(status === 'installed' || status === 'outdated', type.name).toBe(!type.name.includes('no hooks'));
    }
  });

  it('refuses a sandbox that has other CLI types and leaves it alone', () => {
    installMockClis(root, realAppData);
    const mixed = JSON.stringify({ ...mockCliTypes(root), other: { id: 'other', spawnCommand: 'claude' } });
    writeFileSync(typesFile(), mixed);
    expect(() => installMockClis(root, realAppData)).toThrow(/needs a new sandbox/);
    expect(readFileSync(typesFile(), 'utf8')).toBe(mixed);
  });

  it('refuses a real CLI folder, or a link that leads out, before writing anything', () => {
    const userHome = join(root, 'user');
    const box = join(root, 'box');
    const outside = join(userHome, '.claude');
    mkdirSync(outside, { recursive: true });
    const install = (dir: string) => () => installMockClis(dir, realAppData, { userHome });
    for (const dir of [join(outside, 'x'), join(userHome, '.codex', 'x'), join(userHome, '.claude-work', 'x'), userHome]) {
      expect(install(dir), dir).toThrow(/real CLI folder/);
    }
    for (const link of ['appdata', 'mock-cli', join('mock-cli', 'claude'), join('mock-cli', 'home')]) {
      mkdirSync(resolve(box, link, '..'), { recursive: true });
      symlinkSync(outside, join(box, link), 'junction');
      expect(install(box), link).toThrow(/is a link/);
      rmSync(join(box, link)); // the link only
    }
    const alias = join(root, 'alias');
    symlinkSync(outside, alias, 'junction');
    expect(install(alias)).toThrow(/real CLI folder/);
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(userHome, '.codex'))).toBe(false);
    expect(install(box)).not.toThrow();
  });

  it('gives the sandbox an empty home on every start, and leaves any other sandbox alone', () => {
    const changed = ['USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'TMPDIR', 'GIT_CONFIG_GLOBAL', 'COPILOT_HOME'];
    const before = Object.fromEntries(changed.map(name => [name, process.env[name]]));
    const accounts = { CLAUDE_CONFIG_DIR: join(root, 'account'), CODEX_HOME: join(root, 'account') };
    const boot = (dir: string) => {
      for (const [name, value] of Object.entries(accounts)) vi.stubEnv(name, value);
      const context = resolveSandboxContext({ argv: [`--sandbox=${dir}`], env: {}, realAppDataBase: realAppData })!;
      prepareSandboxEnvironment(context, process.env);
      return groupLoginFolders([], homedir(), process.env).map(folder => folder.dir);
    };
    const realHome = homedir();
    try {
      const plain = boot(join(root, 'plain'));
      expect(homedir()).toBe(realHome);
      expect(plain.every(dir => dir.startsWith(realHome))).toBe(true);
      expect(process.env.CODEX_HOME).toBe(accounts.CODEX_HOME);

      const box = join(root, 'box');
      installMockClis(box, realAppData);
      rmSync(mockHomeDir(box), { recursive: true }); // a cleaned-up home is made again, never replaced by the real one
      const folders = boot(box);
      expect(existsSync(mockHomeDir(box))).toBe(true);
      expect(homedir()).toBe(mockHomeDir(box));
      expect(folders).toHaveLength(3);
      for (const folder of folders) expect(folder.startsWith(mockHomeDir(box)), folder).toBe(true);
      expect(process.env.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(process.env.CODEX_HOME).toBeUndefined();
      // The mock's own guard must still compare with the real home.
      expect(() => assertMockHome(join(realHome, '.codex', 'x'))).toThrow(/real CLI folder/);
    } finally {
      vi.unstubAllEnvs();
      for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  });

  it('every start refuses a link anywhere in the mock folders, and missing CLI types', () => {
    installMockClis(root, realAppData);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    // Junctions, which need no rights on Windows; a linked file such as codex/config.toml is the same kind of entry.
    for (const link of [join('codex', 'config.toml'), join('claude', 'logs'), join('home', '.codex')]) {
      const path = join(root, 'mock-cli', link);
      symlinkSync(outside, path, 'junction');
      expect(() => prepareMockSandbox(root), link).toThrow(/is a link/);
      expect(() => installMockClis(root, realAppData), link).toThrow(/is a link/);
      rmSync(path); // the link only
    }
    expect(() => prepareMockSandbox(root)).not.toThrow();
    rmSync(typesFile());
    expect(() => prepareMockSandbox(root)).toThrow(/CLI types are missing/);
  });

  it('refuses a file that is a hard link to an outside file, and leaves that file alone', () => {
    installMockClis(root, realAppData);
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'mine');
    for (const file of [join(root, MOCK_SANDBOX_MARKER), typesFile(), join(root, 'mock-cli', 'claude', 'settings.json')]) {
      const original = readFileSync(file);
      rmSync(file);
      linkSync(outside, file);
      expect(() => installMockClis(root, realAppData), file).toThrow(/is a link/);
      expect(() => prepareMockSandbox(root), file).toThrow(/is a link/);
      expect(readFileSync(outside, 'utf8')).toBe('mine');
      rmSync(file); // this name only
      writeFileSync(file, original);
    }
    expect(() => prepareMockSandbox(root)).not.toThrow();
  });

  it('is never seeded from the real install, not even by a forced reseed', () => {
    const real = join(root, 'real');
    const box = join(root, 'box');
    const realTypes = join(real, 'Helm', 'profiles', '1', 'config', 'cli-types.yaml');
    mkdirSync(resolve(realTypes, '..'), { recursive: true });
    writeFileSync(realTypes, 'real: { id: real, spawnCommand: claude }');
    const file = installMockClis(box, real);
    const mocks = readFileSync(file, 'utf8');
    const seed = (dir: string) => seedSandboxSettings({ dir, appDataBase: join(dir, 'appdata'), realAppDataBase: real }, { force: true });
    expect(seed(box)).toMatchObject({ seeded: false, reason: 'mock sandbox' });
    expect(readFileSync(file, 'utf8')).toBe(mocks);
    expect(seed(join(root, 'plain')).copied).toContain('profiles/1/config/cli-types.yaml');
  });

  it('--mock-clis does not reuse a running sandbox with other CLI types', () => {
    const [plain, box] = [join(root, 'plain'), join(root, 'box')];
    installMockClis(box, realAppData);
    const launch = (dir: string, mockClis: boolean) => decideLaunch([{ pid: 7, dir }], dir, { mockClis }).action;
    expect(launch(plain, true)).toBe('refuse');
    expect(launch(plain, false)).toBe('reuse');
    expect(launch(box, true)).toBe('reuse');
  });

  it('the mock refuses to run without its folder or inside a real CLI folder', () => {
    expect(() => assertMockHome(undefined)).toThrow(/MOCK_CLI_HOME/);
    for (const name of ['.claude', '.codex', '.copilot']) {
      expect(() => assertMockHome(join(root, name, 'x'), root)).toThrow(/real/);
    }
    expect(assertMockHome(home, root)).toBe(home);
  });
});
