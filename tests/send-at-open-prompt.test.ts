/**
 * What the renderer sends to a terminal that shows a permission prompt: the real senders over the real
 * pty:write handler, PtyManager and screen check. Text sent with a button is refused; typing, a paste and
 * keys go through, since they may be the answer.
 *
 * @vitest-environment jsdom
 */
import { EventEmitter } from 'node:events';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>());
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: (...args: any[]) => any) => { handlers.set(channel, handler); } } }));
vi.mock('../src/utils/logger.js', () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger, default: logger };
});

import { useToast } from '../renderer/composables/useToast.js';
import { SendRefusedError } from '../renderer/checked-send.js';
import { deliverBulkText } from '../renderer/paste-handler.js';
import { deliverPromptSequence } from '../renderer/sequence-delivery.js';
import { state } from '../renderer/state.js';
import { processBindingForSession } from '../renderer/bindings.js';
import { useChipBarStore } from '../renderer/stores/chip-bar.js';
import { setupPtyHandlers } from '../src/electron/ipc/pty-handlers.js';
import { PtyManager } from '../src/session/pty-manager.js';
import { StateDetector } from '../src/session/state-detector.js';
import { copilotCommandApproval } from './fixtures/startup-prompts.js';

const PROMPT = `\x1b[H\x1b[2J${copilotCommandApproval}`;
const COMPOSER = '\x1b[H\x1b[2Jready\r\n> ';

let writes: string[];
let print: (data: string) => void;
let onWrite: (data: string) => void;
let session: Record<string, unknown>;

beforeEach(() => {
  handlers.clear();
  setActivePinia(createPinia());
  writes = [];
  onWrite = () => {};
  session = { id: 's1', name: 'One', cliType: 'agent', processId: 7 };
  const ptyManager = new PtyManager({ spawn: () => ({
    pid: 7, resize: () => {}, kill: () => {}, onExit: () => {},
    onData: (cb: (data: string) => void) => { print = cb; },
    write: (data: string) => { writes.push(data); onWrite(data); },
  }) as any });
  ptyManager.spawn({ sessionId: 's1', command: '' });
  setupPtyHandlers(
    ptyManager, new StateDetector(),
    { getSession: () => session, updateSession: () => {}, hasSession: () => true } as any,
    new EventEmitter() as any,
    { getWindowForSession: () => null, getWindowIdForSession: () => undefined } as any,
  );
  state.sessions = [session as any];
  state.activeSessionId = 's1';
  (window as any).helm = undefined;
  (window as any).gamepadCli = {
    ptyWrite: (...args: unknown[]) => Promise.resolve(handlers.get('pty:write')!({}, ...args)),
    ptyIsPromptOpen: async (...args: unknown[]) => handlers.get('pty:isPromptOpen')!({}, ...args),
    planGetAllDoingForDir: async () => [], planStartableForDir: async () => [],
    configGetChipbarActions: async () => ({ actions: [], inboxDir: '' }),
  };
});

const checked = () => ({ checked: { textWritten: false } });

describe('text sent with a button', () => {
  it('is refused at an open prompt, before anything is written', async () => {
    print(PROMPT);
    await expect(deliverBulkText('s1', 'my draft', { withReturn: true, ...checked() })).rejects.toThrow(/^Not sent: One is waiting for a choice/);
    await expect(deliverPromptSequence('s1', 'work is here{Send}', checked())).rejects.toBeInstanceOf(SendRefusedError);
    expect(writes).toEqual([]);
  });

  it('goes in at a composer', async () => {
    print(COMPOSER);
    await deliverBulkText('s1', 'my draft', { withReturn: true, ...checked() });
    expect(writes).toEqual(['my draft', '\r']);
  });

  it('keeps its Enter back, and says where the text is, when a prompt opens after the text', async () => {
    print(COMPOSER);
    onWrite = () => print(PROMPT);
    await expect(deliverBulkText('s1', 'my draft', { withReturn: true, ...checked() })).rejects.toThrow(/already in the input box, not submitted/);
    expect(writes).toEqual(['my draft']);
  });

  it('is not judged by the screen of an API tool, whose answer can hold a list', async () => {
    session.apiTool = true;
    print(PROMPT);
    await deliverBulkText('s1', 'my draft', { withReturn: true, ...checked() });
    expect(writes).toEqual(['my draft', '\r']);
  });
});

describe('chips at an open prompt', () => {
  it('refuses one with text and shows why, and lets one of keys only answer', async () => {
    print(PROMPT);
    const store = useChipBarStore();
    await store.refresh('s1');
    await store.triggerAction('run the tests{Enter}');
    expect(writes).toEqual([]);
    expect(useToast().toasts.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('waiting for a choice') });

    await store.triggerAction('{Down}{Enter}');
    expect(writes).toEqual(['\x1b[B', '\r']);
  });
});

describe('the Enter Helm adds to a sequence of keys only', () => {
  const DOWN = '\x1b[B';
  const chip = async (sequence: string) => {
    const store = useChipBarStore();
    await store.refresh('s1');
    await store.triggerAction(sequence);
  };
  const button = async (sequence: string) => {
    state.cliBindingsCache = { agent: { A: { action: 'keyboard', sequence } } } as any;
    processBindingForSession('s1', 'A', () => {});
    await new Promise(resolve => setTimeout(resolve, 50));
  };

  it.each([['chip', chip], ['controller button', button]])('stays out of an open prompt, from a %s', async (_name, press) => {
    print(PROMPT);
    await press('{Down}');
    expect(writes).toEqual([DOWN]);
    await press('{Down}{NoSend}');
    expect(writes).toEqual([DOWN, DOWN]);
    await press('{Down}{Enter}');
    expect(writes).toEqual([DOWN, DOWN, DOWN, '\r']);
  });

  it.each([['chip', chip], ['controller button', button]])('still follows without a prompt, from a %s', async (_name, press) => {
    print(COMPOSER);
    await press('{Down}');
    expect(writes).toEqual([DOWN, '\r']);
  });

  it('does not follow keys that closed the prompt themselves', async () => {
    print(PROMPT);
    onWrite = () => print(COMPOSER);
    await chip('{Esc}{Wait 20}');
    expect(writes).toEqual(['\x1b']);
  });

  it('does not go to a prompt that opened while the sequence waited', async () => {
    print(COMPOSER);
    setTimeout(() => print(PROMPT), 20);
    await chip('{Down}{Wait 100}');
    expect(writes).toEqual([DOWN]);
  });

  it('is not judged by the screen of an API tool', async () => {
    session.apiTool = true;
    print(PROMPT);
    await chip('{Down}');
    expect(writes).toEqual([DOWN, '\r']);
  });

  it('is left out when the check fails, and the keys still go out', async () => {
    print(COMPOSER);
    (window as any).gamepadCli.ptyIsPromptOpen = async () => { throw new Error('no answer'); };
    await chip('{Down}');
    expect(writes).toEqual([DOWN]);
  });
});

it('lets the user paste at an open prompt', async () => {
  print(PROMPT);
  await deliverBulkText('s1', 'pasted');
  expect(writes).toEqual(['pasted']);
});
