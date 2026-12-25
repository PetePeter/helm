// Mock CLI: stands in for Claude Code, Codex or Copilot in a Helm SANDBOX, so a test needs no login and no real CLI.
// See "Mock CLIs" in docs/sandbox-mode.md. Development only; it is not part of the installer.
//
//   node mock-cli.mjs --as=claude|codex|copilot [--session-id <id>] [--resume <id> | resume <id> | --continue]
//                     [--trust-screen=<name>|none] [--no-hooks]
//
// MOCK_CLI_HOME (required) holds everything it writes: conversations, trusted folders and the input log
// (logs/<session>.jsonl: every read with its raw bytes, what it meant, and what it chose). It refuses a home in a
// real CLI folder. Arguments it does not know (--mcp-config, -c …) are ignored: Helm adds them per launch.
//
// Typed prompts steer it: "mock:permission", "mock:busy 20" (seconds), "mock:exit 1" (code).

import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertOutsideRealCliFolders, realHomeDir, resolveThroughLinks } from '../../src/utils/sandbox-path-guard.mjs';
import { InputParser } from './input.mjs';
import { keepPasteMarkers } from './windows-input.mjs';
import { MENUS, NOT_RECORDED, PERMISSION_SCREENS, TRUST_SCREENS, mainScreen } from './screens.mjs';

const PASTE_ON = '\x1b[?2004h';
const PASTE_OFF = '\x1b[?2004l';
/** Recorded with Codex 0.178.0 on a fresh start and a resume: sent once its conversation exists. Helm holds the first prompt until then. */
const CODEX_IDLE = '\x1b]7501;state=idle:app=codex\x1b\\';
const ESC_SETTLE_MS = 50;
/** An arrow sent on Claude's first trust paint was lost in the real CLI (UAT U14b). How long that lasts was not measured. */
const CLAUDE_DEAF_MS = Number(process.env.MOCK_CLI_DEAF_MS ?? 300);
const HOOK_TIMEOUT_MS = 5_000;
const DEFAULT_TURN_MS = 300;

export function parseMockArgs(argv) {
  const options = { as: null, sessionId: null, resume: null, continue: false, trustScreen: null, hooks: true };
  for (let index = 0; index < argv.length; index++) {
    const [name, inline] = splitFlag(argv[index]);
    const value = () => inline ?? argv[++index] ?? null;
    if (name === '--as') options.as = value();
    else if (name === '--session-id') options.sessionId = value();
    else if (name === '--resume') options.resume = value();
    else if (name === '--continue' || name === '--last') options.continue = true;
    else if (name === 'resume') {
      const next = argv[index + 1];
      if (next && !next.startsWith('-')) { options.resume = next; index++; }
    } else if (name === '--trust-screen') options.trustScreen = value();
    else if (name === '--no-hooks') options.hooks = false;
  }
  if (!Object.hasOwn(TRUST_SCREENS, options.as ?? '')) throw new Error('--as must be claude, codex or copilot');
  options.trustScreen ??= TRUST_SCREENS[options.as][0] ?? 'none';
  if (options.trustScreen !== 'none' && !TRUST_SCREENS[options.as].includes(options.trustScreen)) {
    throw new Error(`unknown --trust-screen for ${options.as}: ${options.trustScreen} (${[...TRUST_SCREENS[options.as], 'none'].join(', ')})`);
  }
  return options;
}

function splitFlag(argument) {
  const equals = argument.startsWith('--') ? argument.indexOf('=') : -1;
  return equals < 0 ? [argument, undefined] : [argument.slice(0, equals), argument.slice(equals + 1)];
}

/** The mock's own folder. Refuses a missing one, and any place a real CLI keeps its settings. */
export function assertMockHome(home, userHome = realHomeDir()) {
  if (!home) throw new Error('MOCK_CLI_HOME is not set; start the mock through a sandbox with --mock-clis');
  assertOutsideRealCliFolders(home, userHome);
  return resolveThroughLinks(resolve(home));
}

const sameFolder = (path) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);

class MockCli {
  #parser = new InputParser();
  #menu = null;
  #draft = '';
  #queue = [];
  #working = null;
  #escTimer;
  #startedHook = false;
  #hookChain = Promise.resolve();
  #ended = false;

  constructor(options, home, env) {
    this.options = options;
    this.env = env;
    this.as = options.as;
    this.home = home;
    this.cwd = process.cwd();
    this.resumed = false;
    this.source = 'startup';
    this.conversation = { id: options.sessionId ?? randomUUID(), turns: [] };
    for (const folder of ['conversations', 'logs']) mkdirSync(join(home, folder), { recursive: true });
    const logName = String(env.HELM_SESSION_ID || this.conversation.id).replace(/[^A-Za-z0-9_-]/g, '_');
    this.logFile = join(home, 'logs', `${logName}.jsonl`);
  }

  run() {
    this.log('start', { as: this.as, pid: process.pid, cwd: this.cwd, trustScreen: this.options.trustScreen, hooks: this.options.hooks });
    if (!this.loadConversation()) return;
    process.stdin.setRawMode?.(true);
    keepPasteMarkers();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => this.onData(chunk));
    process.stdin.on('end', () => this.exit(0));
    process.stdout.on('resize', () => this.paint());
    process.stdout.write(`\x1b]0;${this.as} (mock)\x07${PASTE_ON}`);
    if (this.options.trustScreen === 'none' || this.isTrusted()) this.becomeReady();
    else this.openMenu(this.options.trustScreen, 'trust', accepted => this.onTrustAnswer(accepted), this.as === 'claude' ? CLAUDE_DEAF_MS : 0);
  }

  // --- what it remembers ---------------------------------------------------

  conversationFile(id) { return join(this.home, 'conversations', `${this.as}-${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}.json`); }

  /** False when a conversation to resume does not exist: the process then ends with code 1. */
  loadConversation() {
    let file = null;
    if (this.options.resume) file = this.conversationFile(this.options.resume);
    else if (this.options.continue) file = this.latestConversation();
    else return true;
    if (!file || !existsSync(file)) {
      process.stdout.write(`${this.as === 'claude' ? 'No conversation found' : `${NOT_RECORDED}: no conversation`} (${this.options.resume ?? 'latest'})\r\n`);
      this.log('exit', { code: 1, reason: 'no conversation' });
      process.exitCode = 1;
      return false;
    }
    this.conversation = JSON.parse(readFileSync(file, 'utf8'));
    this.resumed = true;
    this.source = 'resume';
    return true;
  }

  latestConversation() {
    const folder = join(this.home, 'conversations');
    return readdirSync(folder).filter(name => name.startsWith(`${this.as}-`)).map(name => join(folder, name))
      .filter(file => sameFolder(JSON.parse(readFileSync(file, 'utf8')).cwd ?? '') === sameFolder(this.cwd))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
  }

  trustFile() { return join(this.home, `${this.as}-trusted.json`); }

  trustedFolders() { return existsSync(this.trustFile()) ? JSON.parse(readFileSync(this.trustFile(), 'utf8')) : []; }

  isTrusted() {
    if (this.trustedFolders().includes(sameFolder(this.cwd))) return true;
    // Helm records trust for a Codex factory session in CODEX_HOME/config.toml (codex-folder-trust.ts).
    const config = this.as === 'codex' && this.env.CODEX_HOME ? join(this.env.CODEX_HOME, 'config.toml') : null;
    if (!config || !existsSync(config)) return false;
    return [...readFileSync(config, 'utf8').matchAll(/^\[projects\.'([^']+)'\]\s*\r?\ntrust_level = "trusted"/gm)]
      .some(match => sameFolder(match[1]) === sameFolder(this.cwd));
  }

  // --- input ---------------------------------------------------------------

  onData(chunk) {
    this.log('read', { state: this.state(), raw: chunk });
    clearTimeout(this.#escTimer);
    for (const event of this.#parser.feed(chunk)) this.handle(event);
    this.#escTimer = setTimeout(() => { for (const event of this.#parser.flush()) this.handle(event); }, ESC_SETTLE_MS);
  }

  state() { return this.#menu ? this.#menu.kind : this.#working ? 'working' : 'idle'; }

  handle(event) {
    if (this.#ended) return;
    this.log('input', { state: this.state(), ...event });
    if (this.#menu) this.handleMenu(event);
    else this.handleComposer(event);
  }

  handleMenu(event) {
    const { menu, openedAt, deafMs } = this.#menu;
    if (event.type === 'up' || event.type === 'down') {
      if (Date.now() - openedAt < deafMs) { this.log('lost', { key: event.type, why: 'first paint' }); return; }
      const step = event.type === 'up' ? -1 : 1;
      this.#menu.selected = Math.max(0, Math.min(menu.options.length - 1, this.#menu.selected + step));
      this.paint();
    } else if (event.type === 'enter') this.choose(this.#menu.selected, 'enter');
    else if (event.type === 'esc') this.choose(menu.escape, 'esc');
    else if (event.type === 'ctrl-c') { if (this.#menu.kind === 'trust') this.exit(1); else this.choose(menu.escape, 'ctrl-c'); }
    // Text and pastes do nothing in a menu; the log shows that they arrived there.
  }

  openMenu(name, kind, done, deafMs = 0) {
    const menu = MENUS[name];
    this.#menu = { menu, name, kind, selected: menu.initial, openedAt: Date.now(), deafMs, done };
    this.log('menu', { question: kind, name, source: menu.source, marked: menu.options[menu.initial] });
    this.paint();
  }

  choose(index, by) {
    const { menu, kind, name, done } = this.#menu;
    const accepted = menu.accept.includes(index);
    this.log('choice', { question: kind, name, option: menu.options[index], accepted, by });
    this.#menu = null;
    done(accepted);
  }

  onTrustAnswer(accepted) {
    if (!accepted) { this.exit(1); return; }
    writeFileSync(this.trustFile(), JSON.stringify([...this.trustedFolders(), sameFolder(this.cwd)], null, 2));
    // Recorded: Claude drops bracketed paste when its dialog is answered and turns it on again with its own screen.
    if (this.as === 'claude') process.stdout.write(`${PASTE_OFF}\x1b[H\x1b[J${PASTE_ON}`);
    this.becomeReady();
  }

  becomeReady() {
    this.log('ready', { conversation: this.conversation.id, resumed: this.resumed });
    this.paint();
    // Codex reports its start only with its first turn; the others at once.
    if (this.as === 'codex') process.stdout.write(CODEX_IDLE);
    else this.reportStart();
  }

  handleComposer(event) {
    if (event.type === 'text' || event.type === 'paste') this.#draft += event.text;
    else if (event.type === 'backspace') this.#draft = this.#draft.slice(0, -1);
    else if (event.type === 'clear-line') this.#draft = '';
    else if (event.type === 'ctrl-c' && !this.#working && !this.#draft) { this.exit(0); return; }
    else if (event.type === 'esc' || event.type === 'ctrl-c') {
      if (this.#working) this.#working.stop('interrupted');
      else this.#draft = '';
    } else if (event.type === 'enter') {
      const text = this.#draft;
      this.#draft = '';
      if (text.trim()) this.submit(text);
    }
    this.paint();
  }

  // --- turns ---------------------------------------------------------------

  submit(text) {
    this.log('submit', { text, queued: Boolean(this.#working) });
    if (this.#working) { this.#queue.push(text); return; }
    const command = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (command && this.runCommand(command[1], command[2] ?? '')) return;
    void this.turn(text);
  }

  runCommand(name, argument) {
    if (name === 'exit' || name === 'quit') this.exit(0);
    else if (name === (this.as === 'codex' ? 'new' : 'clear')) {
      this.conversation = { id: randomUUID(), turns: [] };
      this.resumed = false;
      this.source = 'clear';
      this.#startedHook = false;
      this.becomeReady();
    } else if (name === 'rename') this.conversation.name = argument;
    else if (name === 'compact') void this.hook('PreCompact', { trigger: 'manual' });
    else return false;
    return true;
  }

  async turn(prompt) {
    const startedAt = Date.now();
    let stopped = null;
    let wake = () => {};
    this.#working = { prompt, stop: (reason) => { stopped = reason; wake(); } };
    this.paint();
    if (!this.#startedHook) await this.reportStart();
    await this.hook('UserPromptSubmit', { prompt });
    const [, verb, amount] = /mock:(permission|busy|exit)(?:\s+(\d+))?/.exec(prompt) ?? [];
    let reply = 'Mock reply.';
    if (verb === 'permission' && !stopped) reply = await this.askPermission(() => stopped !== null);
    const wait = verb === 'busy' ? Number(amount ?? 10) * 1000 : DEFAULT_TURN_MS;
    if (!stopped) await new Promise(done => { wake = done; setTimeout(done, wait); });
    if (this.#ended) return;
    if (stopped) reply = `Mock: ${stopped}.`;
    this.conversation.cwd = this.cwd;
    this.conversation.turns.push({ prompt, reply, seconds: Math.round((Date.now() - startedAt) / 1000) });
    // Like the real CLIs, a conversation exists only once it has a turn, so an unused session cannot be resumed.
    writeFileSync(this.conversationFile(this.conversation.id), JSON.stringify(this.conversation, null, 2));
    if (!stopped) await this.hook('Stop', { stop_hook_active: false });
    this.#working = null;
    this.log('turn-end', { reply });
    if (verb === 'exit' && !stopped) { this.exit(Number(amount ?? 0)); return; }
    this.paint();
    // A queued command starts no turn, so go on until one does.
    while (!this.#working && !this.#ended && this.#queue.length > 0) this.submit(this.#queue.shift());
  }

  async askPermission(isStopped) {
    const tool = { tool_name: 'Bash', tool_input: { command: 'mkdir mock-folder' } };
    const decision = await this.hook('PreToolUse', tool);
    if (decision?.hookSpecificOutput?.permissionDecision === 'deny' || decision?.permissionDecision === 'deny' || decision?.decision === 'block') {
      return 'Mock: a hook refused the command.';
    }
    if (isStopped()) return ''; // interrupted while the hook was answering: the question never opens
    const allowed = await new Promise(done => this.openMenu(PERMISSION_SCREENS[this.as], 'permission', done));
    this.paint();
    if (!allowed) return 'Mock: you refused the command.';
    await this.hook('PostToolUse', { ...tool, tool_response: 'mock: nothing was run' });
    return 'Mock: you allowed the command (nothing was run).';
  }

  // --- hooks ---------------------------------------------------------------

  reportStart() {
    this.#startedHook = true;
    return this.hook('SessionStart', { source: this.source });
  }

  /** Posts what helm-hook would. In order, and never fatal: a hook that fails must not stop the CLI. */
  hook(event, fields) {
    const payload = { session_id: this.conversation.id, cwd: this.cwd, hook_event_name: event, ...fields };
    const result = this.#hookChain.then(() => this.postHook(event, payload));
    this.#hookChain = result.catch(() => null);
    return this.#hookChain;
  }

  async postHook(event, payload) {
    const { HELM_HOOK_URL: url, HELM_MCP_TOKEN: token } = this.env;
    // Copilot's hook names and payloads were not recorded, so that mode sends none.
    if (!this.options.hooks || this.as === 'copilot' || !url || !token) return null;
    if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) return null;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ cli: this.as, event, payload }),
        signal: AbortSignal.timeout(HOOK_TIMEOUT_MS),
      });
      const text = await response.text();
      this.log('hook', { event, status: response.status, session: payload.session_id });
      return response.ok && text ? JSON.parse(text) : null;
    } catch (error) {
      this.log('hook', { event, error: String(error) });
      return null;
    }
  }

  // --- output --------------------------------------------------------------

  paint() {
    if (this.#ended) return;
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    const lines = this.#menu
      ? this.#menu.menu.render({ cols: cols - 1, cwd: this.cwd, selected: this.#menu.selected })
      : mainScreen({
        as: this.as, cols: cols - 1, cwd: this.cwd, turns: this.conversation.turns, working: this.#working?.prompt ?? null,
        draft: this.#draft, resumed: this.resumed,
      });
    process.stdout.write(`\x1b[?25l\x1b[H${lines.slice(-(rows - 1)).map(line => `${clip(line, cols - 1)}\x1b[K`).join('\r\n')}\x1b[J`);
  }

  exit(code) {
    if (this.#ended) return;
    this.#ended = true;
    clearTimeout(this.#escTimer);
    this.log('exit', { code });
    process.stdin.setRawMode?.(false);
    process.stdout.write(`${PASTE_OFF}\x1b[?25h\r\n`, () => process.exit(code));
  }

  log(kind, fields) {
    appendFileSync(this.logFile, `${JSON.stringify({ at: new Date().toISOString(), kind, ...fields })}\n`);
  }
}

/** Cut a line to the terminal width, so a long one never wraps and shifts the rows below it. Colour codes take no room. */
export function clip(line, width) {
  let room = width;
  return line.replace(/\x1b\[[0-9;]*m|[\s\S]/gu, part => part.length > 2 || room-- > 0 ? part : '');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    new MockCli(parseMockArgs(process.argv.slice(2)), assertMockHome(process.env.MOCK_CLI_HOME), process.env).run();
  } catch (error) {
    process.stderr.write(`mock-cli: ${error.message}\n`);
    process.exitCode = 2;
  }
}
