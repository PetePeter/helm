// Sandbox driver — lets an AI agent (or a script) OPERATE a sandbox Helm. See docs/sandbox-mode.md.
//
//   node scripts/sandbox-drive.mjs <command> [args] [--name=<n> | --dir=<path>] [--window=N]
//   npm run sandbox:drive -- <command> [args]
//
// Output is terse and machine-readable: ONE JSON object per line on stdout ({"ok":true,...} or
// {"ok":false,"error":"..."}), exit code 0/1. Progress notes go to stderr. Screenshots are written
// to a file and reported by path. No new dependency: raw CDP over the `ws` package Helm already ships.
//
// Lifecycle (manages ONLY the sandbox process recorded in the sandbox dir's sandbox.json / sandbox.pid;
// stop re-checks that pid's command line is still `--sandbox=<this dir>` before signalling it):
//   launch [--seed] [--build] [--debug-port=N] [--enable=svc,..] [--allow-dir=P]…   start + wait until ready
//          [--mock-clis]   new sandbox with mock CLIs only: no login, no real CLI (tools/mock-cli)
//          [--mobile [--mobile-host=IP] [--mobile-port=N]]   also run the sandbox's own LAN phone bridge (loopback
//          only; an Android emulator dials 10.0.2.2) — pair it with: mcp mobile_pair_start / _status / _confirm
//   status                      pid / MCP / debug-port liveness
//   list                        every running sandbox on the machine (pid, dir)
//   stop [--all]                stop this sandbox only (--all: every running sandbox, matched by its own --sandbox=<dir>)
//
// ONE sandbox at a time: launch reuses the one already running in the same dir and refuses while a
// different one is up ("already running … use stop first").
//
// UI (over the sandbox window's remote-debugging port, bound to 127.0.0.1; default 9333):
//   windows                     list windows: index, title, url
//   shot [--out f.png] [--selector css]   screenshot a window or one element -> {"shot":"<path>"}
//   click <css|text=…>          click an element ('text=Foo' = deepest visible element containing Foo;
//                               'text="Foo"' = exact). Add --nth=N to pick the Nth match.
//   type <css> <text> [--clear] [--keys]  focus and type (insertText; --keys sends real key events)
//   press <key>                 Enter, Escape, Tab, ArrowDown, Control+K, a, …
//   hover <css>
//   wait <css> [ms]             wait until visible (default 5000 ms)
//   text <css>                  innerText of an element (read the DOM without a screenshot)
//   eval <js>                   evaluate in the renderer, return JSON
//
// Helm itself (the SANDBOX's MCP server, port + token read from the sandbox dir):
//   mcp <tool> [jsonArgs] [--as=<sessionId>]   e.g. mcp session_create '{"cliType":"…","dirPath":"…"}'
//                               --as signs a session token with the sandbox's own secret, for tools
//                               that need a caller identity (session_send_input, session_send_text…).
//
// The debug port exists only in a sandbox (a real Helm launch can never receive it: the app honours
// --sandbox-debug-port only inside sandbox mode).

import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import {
  list, liveSandboxPid, mcp, parseArgs, readRuntime, resolveDir, start, status, stop,
} from './sandbox.mjs';

export const DEFAULT_DEBUG_PORT = 9333;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const note = (message) => process.stderr.write(`[drive] ${message}\n`);

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

const NAMED_KEYS = {
  Enter: { code: 'Enter', vk: 13, text: '\r' }, Tab: { code: 'Tab', vk: 9 }, Escape: { code: 'Escape', vk: 27 },
  Backspace: { code: 'Backspace', vk: 8 }, Delete: { code: 'Delete', vk: 46 }, Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 }, ArrowUp: { code: 'ArrowUp', vk: 38 }, ArrowRight: { code: 'ArrowRight', vk: 39 },
  ArrowDown: { code: 'ArrowDown', vk: 40 }, Home: { code: 'Home', vk: 36 }, End: { code: 'End', vk: 35 },
  PageUp: { code: 'PageUp', vk: 33 }, PageDown: { code: 'PageDown', vk: 34 },
};
for (let i = 1; i <= 12; i++) NAMED_KEYS[`F${i}`] = { code: `F${i}`, vk: 111 + i };
const MODIFIER_BITS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 };

/** 'Control+Shift+K' -> the CDP fields for dispatchKeyEvent. Exported for tests. */
export function parseKey(spec) {
  const parts = String(spec).split('+');
  const keyName = parts.pop() || '+';
  let modifiers = 0;
  for (const modifier of parts) {
    const bit = MODIFIER_BITS[modifier] ?? MODIFIER_BITS[modifier[0]?.toUpperCase() + modifier.slice(1).toLowerCase()];
    if (!bit) throw new Error(`unknown modifier "${modifier}" in key "${spec}"`);
    modifiers |= bit;
  }
  const named = NAMED_KEYS[keyName] ?? NAMED_KEYS[keyName[0]?.toUpperCase() + keyName.slice(1)];
  if (named) return { key: named.key ?? keyName, code: named.code, windowsVirtualKeyCode: named.vk, text: named.text, modifiers };
  if (keyName.length !== 1) throw new Error(`unknown key "${keyName}"`);
  const upper = keyName.toUpperCase();
  const isLetter = /[a-z]/i.test(keyName);
  const isDigit = /[0-9]/.test(keyName);
  const shifted = (modifiers & MODIFIER_BITS.Shift) !== 0;
  return {
    key: isLetter && shifted ? upper : keyName,
    code: isLetter ? `Key${upper}` : isDigit ? `Digit${keyName}` : '',
    // Punctuation has no portable virtual-key code, and its char code is NOT one: '%' is 37 — ArrowLeft.
    // Send those as text-bearing key events with no virtual key, so they type themselves.
    windowsVirtualKeyCode: isLetter || isDigit ? upper.charCodeAt(0) : keyName === ' ' ? 32 : 0,
    // A chord with Control/Alt/Meta produces no text, only the key events.
    text: modifiers & (MODIFIER_BITS.Control | MODIFIER_BITS.Alt | MODIFIER_BITS.Meta) ? undefined : (isLetter && shifted ? upper : keyName),
    modifiers,
  };
}

// ---------------------------------------------------------------------------
// CDP
// ---------------------------------------------------------------------------

class CdpSession {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
  }

  async open() {
    this.socket = new WebSocket(this.url, { perMessageDeflate: false });
    await new Promise((done, fail) => { this.socket.once('open', done); this.socket.once('error', fail); });
    this.socket.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      const waiter = message.id === undefined ? undefined : this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.fail(new Error(message.error.message)); else waiter.done(message.result);
    });
    return this;
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => { this.pending.delete(id); fail(new Error(`CDP ${method} timed out`)); }, 20_000);
      this.pending.set(id, { done: (v) => { clearTimeout(timer); done(v); }, fail: (e) => { clearTimeout(timer); fail(e); } });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() { try { this.socket.close(); } catch { /* already closed */ } }
}

/** In-page element lookup. Registers the match as window.__driveEl and reports its on-screen geometry. */
const FIND_SOURCE = `((selector, nth) => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const norm = (t) => String(t || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  let candidates;
  if (selector.startsWith('text=')) {
    let want = selector.slice(5);
    let exact = false;
    if (want.length > 1 && want.startsWith('"') && want.endsWith('"')) { want = want.slice(1, -1); exact = true; }
    want = norm(want);
    const has = (el) => { const t = norm(el.innerText || el.textContent); return exact ? t === want : t.includes(want); };
    candidates = [...document.querySelectorAll('body *')].filter((el) => !/^(SCRIPT|STYLE)$/.test(el.tagName) && has(el)
      && ![...el.children].some(has));
  } else {
    candidates = [...document.querySelectorAll(selector)];
  }
  const matches = candidates.filter(visible);
  const el = matches[nth || 0];
  if (!el) return null;
  window.__driveEl = el;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height, count: matches.length };
})`;

async function listWindows(runtime) {
  if (!runtime?.debugPort) throw new Error('sandbox has no debug port; launch it with the driver (default 9333)');
  const response = await fetch(`http://127.0.0.1:${runtime.debugPort}/json/list`, { signal: AbortSignal.timeout(5000) });
  const targets = (await response.json()).filter((target) => target.type === 'page');
  return targets.map((target, index) => ({ index, title: target.title, url: target.url, ws: target.webSocketDebuggerUrl }));
}

/**
 * The window to drive: ONLY one titled `[SANDBOX …]`. Falling back to "the first page" could attach to a different
 * app that happens to own the debug port. Pure; null when there is none.
 */
export function pickWindow(windows, windowFlag) {
  const isSandbox = (w) => w.title.startsWith('[SANDBOX');
  if (windowFlag === undefined) return windows.find(isSandbox) ?? null;
  const wanted = windows[Number(windowFlag)];
  return wanted && isSandbox(wanted) ? wanted : null;
}

async function attach(runtime, flags) {
  // The title prefix appears once the renderer has mounted; give a freshly launched window a few seconds.
  const deadline = Date.now() + 10_000;
  let wanted = null;
  for (;;) {
    wanted = pickWindow(await listWindows(runtime), flags.window);
    if (wanted || Date.now() >= deadline) break;
    await sleep(500);
  }
  if (!wanted) throw new Error(`no sandbox window to drive (a window titled "[SANDBOX …]"${flags.window === undefined ? '' : `, index ${flags.window}`}) on debug port ${runtime.debugPort}`);
  const cdp = await new CdpSession(wanted.ws).open();
  // The sandbox window is usually behind the user's own windows. Emulated focus makes the page behave
  // as focused (key events, :focus, xterm's textarea) WITHOUT raising it or taking the real keyboard focus.
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  return cdp;
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description?.split('\n')[0] ?? result.exceptionDetails.text);
  }
  return result.result?.value;
}

/** Find a visible element, waiting up to `timeout` ms for it to appear. */
async function locate(cdp, selector, { nth = 0, timeout = 3000 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const hit = await evaluate(cdp, `${FIND_SOURCE}(${JSON.stringify(selector)}, ${Number(nth)})`);
    if (hit) return hit;
    if (Date.now() >= deadline) throw new Error(`no visible element for "${selector}" within ${timeout}ms`);
    await sleep(100);
  }
}

async function mouse(cdp, type, x, y, extra = {}) {
  await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'none', ...extra });
}

async function pressKey(cdp, spec) {
  const k = parseKey(spec);
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode, modifiers: k.modifiers };
  await cdp.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text ? { text: k.text } : {}) });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function needRuntime(flags) {
  const dir = resolveDir(flags);
  const runtime = readRuntime(dir);
  if (!runtime || !liveSandboxPid(dir)) throw new Error(`no running sandbox in ${dir} (run: launch)`);
  return { dir, runtime };
}

async function withPage(flags, run) {
  const { dir, runtime } = needRuntime(flags);
  const cdp = await attach(runtime, flags);
  try { return await run(cdp, { dir, runtime }); } finally { cdp.close(); }
}

const timeoutOf = (flags, fallback = 3000) => (flags.timeout ? Number(flags.timeout) : fallback);

function portIsFree(port) {
  return new Promise((done) => {
    const probe = createServer();
    probe.once('error', () => done(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)));
  });
}

/** The first free port in [start, start+count). Throws when there is none — never returns a busy one. */
export async function findFreePort(start, count = 31, isFree = portIsFree) {
  for (let port = start; port < start + count; port++) if (await isFree(port)) return port;
  throw new Error(`No free port in ${start}-${start + count - 1}`);
}

const COMMANDS = {
  async launch({ flags, allowDirs }) {
    const launchFlags = { ...flags, detach: true, wait: true };
    launchFlags['debug-port'] = typeof flags['debug-port'] === 'string' ? flags['debug-port'] : String(await findFreePort(DEFAULT_DEBUG_PORT));
    // The driver never seeds unless asked: an agent's test sandbox starts clean.
    if (flags.seed !== true) launchFlags['no-seed'] = true;
    // Building is the launcher's decision (--build, or nothing built yet); never implicit.
    return start({ flags: launchFlags, allowDirs });
  },

  async status({ flags }) {
    return status({ flags });
  },

  async stop({ flags }) {
    return stop({ flags });
  },

  async list() {
    return list();
  },

  async windows({ flags }) {
    const { runtime } = needRuntime(flags);
    for (const w of await listWindows(runtime)) out({ i: w.index, title: w.title, url: w.url });
    return 0;
  },

  async shot({ flags }) {
    return withPage(flags, async (cdp, { dir }) => {
      let clip;
      if (typeof flags.selector === 'string') {
        const box = await locate(cdp, flags.selector, { nth: flags.nth, timeout: timeoutOf(flags) });
        clip = { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 };
      }
      const result = await cdp.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip } : {}) });
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const file = resolve(typeof flags.out === 'string' ? flags.out : join(dir, 'shots', `shot-${stamp}.png`));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from(result.data, 'base64'));
      out({ ok: true, shot: file, ...(clip ? { selector: flags.selector } : {}) });
      return 0;
    });
  },

  async click({ flags, positional }) {
    return withPage(flags, async (cdp) => {
      const box = await locate(cdp, positional.join(' '), { nth: flags.nth, timeout: timeoutOf(flags) });
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await mouse(cdp, 'mouseMoved', x, y);
      await mouse(cdp, 'mousePressed', x, y, { button: 'left', clickCount: 1, buttons: 1 });
      await mouse(cdp, 'mouseReleased', x, y, { button: 'left', clickCount: 1 });
      out({ ok: true, click: positional.join(' '), matches: box.count });
      return 0;
    });
  },

  async hover({ flags, positional }) {
    return withPage(flags, async (cdp) => {
      const box = await locate(cdp, positional.join(' '), { nth: flags.nth, timeout: timeoutOf(flags) });
      await mouse(cdp, 'mouseMoved', box.x + box.width / 2, box.y + box.height / 2);
      out({ ok: true, hover: positional.join(' ') });
      return 0;
    });
  },

  async type({ flags, positional }) {
    const [selector, ...rest] = positional;
    const text = rest.join(' ');
    if (!selector || rest.length === 0) throw new Error('usage: type <css> <text>');
    return withPage(flags, async (cdp) => {
      await locate(cdp, selector, { nth: flags.nth, timeout: timeoutOf(flags) });
      await evaluate(cdp, `(() => { const el = window.__driveEl; el.focus(); ${flags.clear === true ? 'el.select && el.select();' : ''} })()`);
      if (flags.clear === true) await pressKey(cdp, 'Backspace');
      if (flags.keys === true) for (const char of text) await pressKey(cdp, char);
      else await cdp.send('Input.insertText', { text });
      out({ ok: true, typed: text.length });
      return 0;
    });
  },

  async press({ flags, positional }) {
    if (!positional[0]) throw new Error('usage: press <key>');
    return withPage(flags, async (cdp) => {
      await pressKey(cdp, positional[0]);
      out({ ok: true, press: positional[0] });
      return 0;
    });
  },

  async wait({ flags, positional }) {
    const [selector, ms] = positional;
    if (!selector) throw new Error('usage: wait <css> [ms]');
    return withPage(flags, async (cdp) => {
      const started = Date.now();
      await locate(cdp, selector, { nth: flags.nth, timeout: Number(ms ?? 5000) });
      out({ ok: true, wait: selector, ms: Date.now() - started });
      return 0;
    });
  },

  async text({ flags, positional }) {
    return withPage(flags, async (cdp) => {
      await locate(cdp, positional.join(' '), { nth: flags.nth, timeout: timeoutOf(flags) });
      out({ ok: true, text: await evaluate(cdp, 'window.__driveEl.innerText') });
      return 0;
    });
  },

  async eval({ flags, positional }) {
    if (!positional[0]) throw new Error('usage: eval <js>');
    return withPage(flags, async (cdp) => {
      out({ ok: true, value: await evaluate(cdp, positional.join(' ')) ?? null });
      return 0;
    });
  },

  async mcp({ flags, positional }) {
    const { runtime } = needRuntime(flags);
    const [tool, rawArgs] = positional;
    if (!tool) throw new Error('usage: mcp <tool> [jsonArgs]');
    const reply = await mcp(runtime, 'tools/call', { name: tool, arguments: rawArgs ? JSON.parse(rawArgs) : {} },
      typeof flags.as === 'string' ? flags.as : undefined);
    if (reply.error) { out({ ok: false, error: reply.error.message }); return 1; }
    const result = reply.result ?? {};
    out({ ok: result.isError !== true, result: parseToolResult(result) });
    return result.isError ? 1 : 0;
  },
};

/** MCP text content is usually JSON; some tools append a plain-text reminder after a blank line. */
export function parseToolResult(result) {
  const text = result?.content?.find((part) => part.type === 'text')?.text;
  if (typeof text !== 'string') return result;
  for (const candidate of [text, text.split('\n\n')[0]]) {
    try { return JSON.parse(candidate); } catch { /* try the next shape */ }
  }
  return text;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const run = COMMANDS[parsed.command];
  if (!run) throw new Error(`unknown command "${parsed.command}" (${Object.keys(COMMANDS).join(', ')})`);
  process.exitCode = await run(parsed);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { out({ ok: false, error: error.message }); process.exitCode = 1; });
}
