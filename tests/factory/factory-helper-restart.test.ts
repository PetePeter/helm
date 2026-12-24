/**
 * A factory helper that reported still closes after five quiet minutes when Helm was restarted, and when its
 * terminal only answered the CLI by itself. Real service, hook tracker, state detector and pty handlers; the
 * session goes through a real save and load. Only the terminal and the window are fakes.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => new Map<string, (...args: unknown[]) => any>());
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => any) => { ipc.set(channel, handler); } } }));
vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { setupPtyHandlers } from '../../src/electron/ipc/pty-handlers.js';
import { HookTracker } from '../../src/session/hooks/hook-tracker.js';
import { normaliseHookEvent } from '../../src/session/hooks/hook-normaliser.js';
import { loadSessions, saveSessions } from '../../src/session/session-persistence.js';
import { StateDetector, type ActivityTimeouts } from '../../src/session/state-detector.js';
import { unsentInput } from '../../src/session/unsent-input.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.setConfig({ testTimeout: 60_000 });

const MINUTE = 60_000;
const FOCUS = '\x1b[I';
/** What a terminal sends without a key. */
const REPORTS: Array<[string, string]> = [
  ['focus', '\x1b[I\x1b[O'],
  ['device attributes', '\x1b[?1;2c\x1b[>0;276;0c'],
  ['cursor position and status', '\x1b[12;40R\x1b[0n'],
  ['a mode report', '\x1b[?2026;2$y'],
  ['a colour', '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\'],
  ['the terminal version', '\x1bP>|xterm.js(5.5.0)\x1b\\'],
  ['the mouse', '\x1b[<35;20;10M'],
];

// The clock keeps running and can be moved forward: git and message delivery run for real.
const realNow = Date.now;
let skipped = 0;
let detectors: StateDetector[] = [];
beforeEach(() => { skipped = 0; vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skipped); });
afterEach(() => {
  for (const detector of detectors.splice(0)) detector.dispose();
  vi.restoreAllMocks();
});

async function setup() {
  const h = makeFactoryHarness({ git: true });
  const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false, maxWorkers: 1 });
  const fm = h.service.spawnCli('claude-code', h.workDir, 'FM Alpha', { roleId: 'factory-manager', factoryId: factory.id }).id;

  let tracker: HookTracker;
  let pty: EventEmitter;
  /** What a Helm process brings up around its sessions. */
  const startHelm = (timeouts?: Partial<ActivityTimeouts>) => {
    const detector = new StateDetector(timeouts);
    detectors.push(detector);
    pty = Object.assign(new EventEmitter(), {
      has: () => true, write: () => true, setActivityMarker: () => {}, setWriteGate: () => {}, setDeliveryGate: () => {},
    });
    const windows = { isSessionOwnedByWebContents: () => true, getWindowForSession: () => undefined };
    setupPtyHandlers(pty as never, detector, h.sessionManager as never, new EventEmitter() as never, windows as never);
    tracker = new HookTracker({
      stateDetector: detector, sessionManager: h.sessionManager as never, planManager: h.planManager, flashAttention: () => {},
      handoverDelivery: { deliverFromPreCompact: () => {}, peek: () => undefined } as never,
      artifactManager: {} as never, artifactAttachments: {} as never,
    });
    h.service.startIdleSequenceManagerReaper();
  };
  startHelm();

  const id = (await h.service.factorySpawn(fm, { roleId: 'helper', cliTypeId: 'claude-code', stallReason: 'Blocked', prompt: 'Unblock it' })).sessionId;
  const hook = (event: string, payload: Record<string, unknown> = {}) =>
    tracker.handle({ ...normaliseHookEvent({ cli: 'claude', event, payload })!, helmSessionId: id });
  const report = async () => {
    await h.service.sendTextToSession(fm, 'Done', { senderSessionId: id, senderSessionName: 'Helper' });
    hook('Stop');
  };
  hook('SessionStart', { source: 'startup' });
  hook('UserPromptSubmit');

  return {
    h, id, hook, report,
    session: () => h.sessions.get(id)!,
    output: (data: string) => { pty.emit('data', id, data); },
    /** The terminal view's own path for everything xterm emits. */
    type: (data: string) => { expect(ipc.get('pty:write')!({}, id, data)).toEqual({ success: true }); },
    restart: (timeouts?: Partial<ActivityTimeouts>) => {
      const dir = mkdtempSync(join(tmpdir(), 'helm-helper-'));
      try {
        const file = join(dir, 'sessions.yaml');
        saveSessions([h.sessions.get(id) as never], file);
        h.sessions.set(id, loadSessions(file)[0]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      startHelm(timeouts);
      hook('SessionStart', { source: 'resume' });
    },
    /** Let time pass, then look at the helpers: is this one still open? */
    openAfter: async (ms: number) => {
      skipped += ms;
      await h.service.helpersChecked();
      return h.sessions.has(id);
    },
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

describe('a reported helper after a Helm restart', () => {
  it.each([['at once', 0], ['during its five minutes', 3 * MINUTE]])('closes five minutes after the resume, restarted %s', async (_name, wait) => {
    const s = await setup();
    await s.report();
    expect(await s.openAfter(wait)).toBe(true);
    s.restart();
    s.type(FOCUS);
    expect(await s.openAfter(4 * MINUTE)).toBe(true);
    expect(await s.openAfter(1.1 * MINUTE)).toBe(false);
  });

  it.each(REPORTS)('closes when its terminal only sent: %s', async (_name, data) => {
    const s = await setup();
    await s.report();
    s.restart();
    s.type(data);
    expect(await s.openAfter(5.1 * MINUTE)).toBe(false);
  });

  it('is not held up by what its idle terminal prints', async () => {
    const s = await setup();
    await s.report();
    s.restart({ hookSilenceMs: 10, idleMs: 10 });
    skipped += 4.9 * MINUTE;
    s.output('status line');
    await vi.waitFor(() => expect(s.session().activityLevel).toBe('idle'));
    expect(await s.openAfter(0.2 * MINUTE)).toBe(false);
  });

  it.each<[string, (s: Setup) => unknown]>([
    ['got a new prompt', s => s.hook('UserPromptSubmit')],
    ['runs a tool', s => s.hook('PreToolUse', { tool_name: 'Bash' })],
    ['reported again and works on', async s => {
      await s.h.service.sendTextToSession(s.session().reportsTo, 'Almost', { senderSessionId: s.id, senderSessionName: 'Helper' });
    }],
    ['has an uncommitted file', s => writeFileSync(join(s.h.workDir, 'half-done.txt'), 'x')],
    ['got a letter typed by the user', s => { s.type('y'); unsentInput.clear(s.id); }],
  ])('stays when it %s', async (_name, act) => {
    const s = await setup();
    await s.report();
    s.restart();
    await act(s);
    expect(await s.openAfter(6 * MINUTE)).toBe(true);
  });

  it('stays when it had not reported', async () => {
    const s = await setup();
    s.restart();
    expect(await s.openAfter(6 * MINUTE)).toBe(true);
  });
});

it('a reported helper whose terminal only gets the focus closes after five minutes, without a restart too', async () => {
  const s = await setup();
  await s.report();
  s.type(FOCUS);
  s.type('\x1b[O');
  expect(await s.openAfter(4 * MINUTE)).toBe(true);
  expect(await s.openAfter(1.1 * MINUTE)).toBe(false);
});

describe('what counts as the user taking a session over', () => {
  it.each(REPORTS)('not: %s', async (_name, data) => {
    const s = await setup();
    const manager = s.session().reportsTo;
    expect(manager).toBeTruthy();
    s.type(data);
    expect(s.session().reportsTo).toBe(manager);
  });

  it.each([
    ['a letter', 'y'],
    ['Enter', '\r'],
    ['Esc', '\x1b'],
    ['an arrow key', '\x1b[A'],
    ['a function key', '\x1b[15~'],
    ['Shift+F3, shaped like a cursor report', '\x1b[1;2R'],
    ['a report with a key behind it', '\x1b[Iy'],
    ['a report with a key before it', 'y\x1b[I'],
    ['half a report', '\x1b[?1;2'],
    ['a paste that looks like a report', '\x1b[200~\x1b[I\x1b[201~'],
  ])('yes: %s', async (_name, data) => {
    const s = await setup();
    s.type(data);
    expect(s.session().reportsTo).toBeUndefined();
    unsentInput.clear(s.id);
  });
});
