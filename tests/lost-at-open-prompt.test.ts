/**
 * Text Helm types without a delivery of its own (rename, init items, a wait-until resume), and who is told when
 * text is given up at an open prompt: the real profile composition, spawn, delivery and screen check over
 * scripted PTYs.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger, default: logger };
});

import { ConfigLoader } from '../src/config/loader.js';
import { UserProfileStore } from '../src/config/user-profile-store.js';
import { ProfileRuntimeComposition } from '../src/electron/profile-runtime-composition.js';
import { ChatBroker } from '../src/session/chat/chat-broker.js';
import { USER_CHOICE_WAIT_MS } from '../src/session/choice-prompt-hold.js';
import { spawnConfiguredSession } from '../src/session/configured-session-spawn.js';
import { HandoverDelivery } from '../src/session/handover-delivery.js';
import { HookReceiver } from '../src/session/hooks/hook-receiver.js';
import { PtyManager } from '../src/session/pty-manager.js';
import { StateDetector } from '../src/session/state-detector.js';
import { getProfileConfigDir } from '../src/utils/app-paths.js';
import { copilotCommandApproval } from './fixtures/startup-prompts.js';

const PROMPT = `\x1b[H\x1b[2J${copilotCommandApproval}`;
const COMPOSER = '\x1b[H\x1b[2Jready\r\n> ';
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let root: string;
let nextId = 0;

function build() {
  const globalConfigDir = join(root, 'Helm', 'config');
  const configDir = getProfileConfigDir('1', root);
  mkdirSync(globalConfigDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(globalConfigDir, 'settings.yaml'), '{}\n');
  writeFileSync(join(configDir, 'cli-types.yaml'), YAML.stringify({
    agent: {
      name: 'Agent', displayName: 'Agent', spawnCommand: 'agent', submitSuffix: '\\r',
      renameCommand: '/rename {cliSessionName}', initialPromptDelay: 0,
      initialPrompt: [{ label: 'one', sequence: 'init one{Enter}' }, { label: 'two', sequence: 'init two{Enter}' }],
      patterns: [
        { regex: 'limit reached', action: 'wait-until', waitMs: 1000, onResume: 'carry on{Enter}' },
        { regex: 'proceed\\?', action: 'send-text', sequence: 'y' },
      ],
    },
  }));
  const profiles = new UserProfileStore(globalConfigDir);
  writeFileSync(profiles.filePath, YAML.stringify({ version: 1, profiles: [{ id: '1', name: 'One', pinHash: null }] }));
  const configLoader = new ConfigLoader({ userProfileId: '1', profileConfigDir: configDir, globalConfigDir });

  const spawned: Array<{ writes: string[]; print: (data: string) => void }> = [];
  const ptyManager = new PtyManager({ spawn: () => {
    const terminal = { writes: [] as string[], print: (_data: string) => {} };
    spawned.push(terminal);
    return {
      pid: 7, resize: () => {}, kill: () => {}, onExit: () => {},
      onData: (cb: (data: string) => void) => { terminal.print = cb; },
      write: (data: string) => {
        terminal.writes.push(data);
        if (data === '\r') setTimeout(() => terminal.print('ok'), 50); // It takes a submit, so nothing is sent again.
      },
    } as any;
  } });
  const composition = new ProfileRuntimeComposition({ configLoader, userProfileStore: profiles, ptyManager });
  const runtime = composition.getRequiredRuntime('1');
  runtime.projectStore.resolveForPath(root);
  const notices: Array<{ sessionId: string; title: string; text: string }> = [];
  composition.registerProfileServices({
    stateDetector: new StateDetector(),
    notificationManager: {
      flashAttention: () => undefined,
      notifyLlmDirected: (sessionId: string, title: string, text: string) => { notices.push({ sessionId, title, text }); return 'none'; },
    } as never,
    hookReceiver: new HookReceiver(),
    adminHandover: new HandoverDelivery(ptyManager, runtime.sessionManager, async () => undefined, () => undefined),
    chatBroker: new ChatBroker(),
    apiContextSize: () => ({ available: false }),
  });

  /** A running session whose terminal shows `screen`, with nothing typed into it yet. */
  const session = (screen: string) => {
    const id = `lost-${nextId++}`;
    ptyManager.spawn({ sessionId: id, command: '' });
    runtime.sessionManager.addSession({ id, name: id, cliType: 'agent', processId: 7, workingDir: root });
    const terminal = spawned.at(-1)!;
    terminal.print('\x1b[?2004h');
    terminal.print(screen);
    return { id, writes: terminal.writes, print: terminal.print };
  };
  /** A session started through the real spawn path, with a first prompt. */
  const start = (screen: string, creator?: string) => {
    const { sessionId } = spawnConfiguredSession({
      ptyManager, sessionManager: runtime.sessionManager, configLoader, cliType: 'agent', cwd: root,
      sessionId: `lost-${nextId++}`, contextText: 'the first task', fallbackCompleteDelayMs: 0,
    });
    if (creator) runtime.sessionManager.updateSession(sessionId, { createdBySessionId: creator });
    const terminal = spawned.at(-1)!;
    terminal.writes.length = 0; // The launch command.
    terminal.print('\x1b[?2004h');
    terminal.print(screen);
    return { id: sessionId, ...terminal };
  };
  return { runtime, notices, session, start };
}

const count = (writes: string[], text: string) => writes.filter(data => data.includes(text)).length;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'helm-lost-prompt-'));
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('start-up text at an open prompt', () => {
  it('waits for the answer, then types the rename, each init item and the first prompt once', async () => {
    const { start, notices } = build();
    const { writes, print } = start(PROMPT);
    await later(5 * 60_000);
    expect(writes).toEqual([]);

    print(COMPOSER);
    await later(60_000);
    const lost = notices.filter(notice => notice.title === 'First prompt not delivered');
    for (const text of ['/rename', 'init one', 'init two', 'the first task']) expect(count(writes, text), text).toBe(1);
    expect(lost).toEqual([]);
  });

  it('skips it all at the limit and tells the creator that the first prompt was lost', async () => {
    const { session, start, notices } = build();
    const creator = session(COMPOSER);
    const { id, writes } = start(PROMPT, creator.id);
    // The rename and the init items share one wait; the first prompt has its own.
    await later(2 * USER_CHOICE_WAIT_MS + 60_000);

    expect(writes).toEqual([]);
    // Told of the block at the start, by the start-up watcher; this is about the loss.
    expect(creator.writes.filter(data => data.includes(id) && data.includes('was given up'))).toHaveLength(1);
    expect(count(creator.writes, 'the first task')).toBe(0);
    expect(notices.filter(notice => notice.title === 'First prompt not delivered')).toEqual([]);
  });

  it('tells the user when no creator is there', async () => {
    const { start, notices } = build();
    const { id, writes } = start(PROMPT);
    await later(2 * USER_CHOICE_WAIT_MS + 60_000);
    expect(writes).toEqual([]);
    expect(notices.filter(notice => notice.title !== 'Startup prompt blocked'))
      .toMatchObject([{ sessionId: id, title: 'First prompt not delivered' }]);
  });
});

describe('pattern rules at an open prompt', () => {
  it('holds a scheduled resume until the answer, and presses its Enter as a key', async () => {
    const { runtime, session } = build();
    const { id, writes, print } = session(PROMPT);
    runtime.patternMatcher.processOutput(id, 'agent', 'limit reached');
    await later(60_000);
    expect(writes).toEqual([]);
    print(COMPOSER);
    await later(5_000);
    expect(writes).toEqual(['\x1b[200~carry on\x1b[201~', '\r']);
  });

  it('gives a resume up at the limit and tells the user', async () => {
    const { runtime, session, notices } = build();
    const { id, writes } = session(PROMPT);
    runtime.patternMatcher.processOutput(id, 'agent', 'limit reached');
    await later(USER_CHOICE_WAIT_MS + 5_000);
    expect(writes).toEqual([]);
    expect(notices).toMatchObject([{ sessionId: id, title: 'Resume not delivered' }]);
  });

  it('still lets a send-text rule answer the prompt at once', async () => {
    const { runtime, session } = build();
    const { id, writes } = session(PROMPT);
    runtime.patternMatcher.processOutput(id, 'agent', 'proceed?');
    await later(10);
    expect(count(writes, 'y')).toBe(1);
  });
});

it('tells the user once when a busy MQTT rule loses its prompts, without their text', async () => {
  const { runtime, session, notices } = build();
  const { id, writes } = session(PROMPT);
  runtime.mqttTriggerManager.createRule({
    name: 'door bell', topic: 'home/door', prompt: 'got {payload}', minIntervalMs: 0, target: { kind: 'session', sessionId: id },
  });
  void runtime.mqttTriggerManager.handleMessage('home/door', 'secret');
  await later(5_000);
  void runtime.mqttTriggerManager.handleMessage('home/door', 'secret');
  await later(USER_CHOICE_WAIT_MS + 10_000);
  expect(writes).toEqual([]);
  expect(notices).toMatchObject([{ sessionId: id, title: 'MQTT prompt not delivered', text: expect.stringContaining('door bell') }]);
  expect(notices[0].text).not.toContain('secret');
});
