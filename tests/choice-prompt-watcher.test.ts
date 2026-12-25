/** The mark for a prompt in the middle of work: real sessions, real rendered screens, both watchers on one field. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChoicePromptWatcher, writeStartupMark } from '../src/session/choice-prompt-watcher.js';
import { SessionManager } from '../src/session/manager.js';
import { serializeSession } from '../src/session/session-persistence.js';
import { StartupPromptWatcher } from '../src/session/startup-prompt-watcher.js';
import { TerminalScreenBuffer } from '../src/session/terminal-screen-buffer.js';
import { claudeIdleScreen, codex178FolderTrust, copilotCommandApproval } from './fixtures/startup-prompts.js';

const CLEAR = '\x1b[H\x1b[2J';
const ID = 's1';
let stop: Array<() => void> = [];

function setup() {
  const sessions = new SessionManager();
  sessions.addSession({ id: ID, name: 'One', cliType: 'copilot', processId: 1 });
  const screens = new TerminalScreenBuffer();
  screens.attach(ID, { cols: 120, rows: 30 });
  let reads = 0;
  let readScreen = (id: string) => screens.viewport(id);
  let exited = false;
  const watcher = new ChoicePromptWatcher({
    sessions, readScreen: id => { reads++; return readScreen(id); }, hasCliExited: () => exited,
  });
  const startup = new StartupPromptWatcher({
    getPrompts: () => [],
    updateSession: (id, updates) => writeStartupMark(sessions, id, updates.blockedOn),
    readScreen: id => screens.viewport(id),
  });
  stop.push(() => { watcher.dispose(); startup.dispose(); });
  const marks: Array<string | undefined> = [];
  sessions.on('session:updated', event => { if (event.blockedOn !== marks.at(-1)) marks.push(event.blockedOn); });
  return {
    sessions, watcher, startup, marks,
    reads: () => reads,
    setRead: (read: typeof readScreen) => { readScreen = read; },
    quit: () => { exited = true; },
    mark: () => sessions.getSession(ID)?.blockedOn,
    print: (text: string) => { screens.append(ID, text); startup.processOutput(ID, text); watcher.processOutput(ID); },
    wait: (ms: number) => vi.advanceTimersByTimeAsync(ms),
  };
}

async function marked() {
  const t = setup();
  t.print(copilotCommandApproval);
  await t.wait(2_000);
  expect(t.mark()).toBe('choice-prompt');
  return t;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { stop.forEach(end => end()); stop = []; vi.useRealTimers(); });

describe('ChoicePromptWatcher', () => {
  it('marks a prompt that stays, though the CLI prints nothing more, and never saves the mark', async () => {
    const t = await marked();
    expect(serializeSession(t.sessions.getSession(ID)!)).not.toHaveProperty('blockedOn');
    const reads = t.reads();
    await t.wait(60_000);
    expect(t.reads()).toBe(reads);
  });

  it('ends the mark soon after the answer', async () => {
    const t = await marked();
    t.print(`${CLEAR}${claudeIdleScreen}`);
    await t.wait(600);
    expect(t.mark()).toBeUndefined();
    expect(t.marks).toEqual(['choice-prompt', undefined]);
  });

  it('keeps the mark through a redraw that arrives in two parts', async () => {
    const t = await marked();
    t.print(`${CLEAR}${copilotCommandApproval.slice(0, 40)}`);
    await t.wait(300);
    expect(t.mark()).toBe('choice-prompt');
    t.print(copilotCommandApproval.slice(40));
    await t.wait(5_000);
    expect(t.marks).toEqual(['choice-prompt']);
  });

  it('marks no list in ordinary output: above a composer, or still being printed', async () => {
    const t = setup();
    t.print(claudeIdleScreen);
    await t.wait(5_000);
    t.print(`${CLEAR}> 1. one\r\n  2. two`);
    for (let n = 3; n < 9; n++) {
      await t.wait(700);
      t.print(`\r\n  ${n}. more`);
    }
    t.print(`\r\n\r\n${claudeIdleScreen}`);
    await t.wait(5_000);
    expect(t.marks).toEqual([]);
  });

  it('reads a session that never stops printing about once a second', async () => {
    const t = setup();
    for (let n = 0; n < 200; n++) { t.print('working\r\n'); await t.wait(50); }
    expect(t.reads()).toBeGreaterThanOrEqual(8);
    expect(t.reads()).toBeLessThanOrEqual(11);
  });

  it('never has two reads of one session open', async () => {
    const t = setup();
    let open = 0;
    let most = 0;
    t.setRead(async () => {
      most = Math.max(most, ++open);
      await new Promise(done => { setTimeout(done, 3_000); });
      open--;
      return ['working'];
    });
    for (let n = 0; n < 100; n++) { t.print('x'); await t.wait(100); }
    expect(most).toBe(1);
    expect(t.reads()).toBeGreaterThan(1);
  });

  it.each([['fails', () => Promise.reject(new Error('gone'))], ['is empty', () => Promise.resolve([])]])('changes nothing when the read %s', async (_name, read) => {
    const t = await marked();
    t.setRead(read);
    t.print(CLEAR);
    await t.wait(5_000);
    expect(t.marks).toEqual(['choice-prompt']);
  });

  it('ends the mark when the CLI quit and left its dialog on the screen', async () => {
    const t = await marked();
    t.quit();
    t.print('\x1b[?2004l');
    await t.wait(600);
    expect(t.mark()).toBeUndefined();
  });

  it('keeps no mark on a frozen session, and tells the windows so last; a thaw looks again', async () => {
    const t = await marked();
    t.sessions.setSessionFrozen(ID, true);
    await t.wait(0);
    expect(t.mark()).toBeUndefined();
    expect(t.marks).toEqual(['choice-prompt', undefined]);
    t.print('\x1b[?25h');
    await t.wait(5_000);
    expect(t.mark()).toBeUndefined();
    t.sessions.setSessionFrozen(ID, false);
    await t.wait(2_000);
    expect(t.mark()).toBe('choice-prompt');
  });

  it('keeps no mark on a restarted session, nor on one that comes back after it was closed', async () => {
    const t = await marked();
    t.sessions.notifySessionStarting({ sessionId: ID, cliType: 'copilot' });
    expect(t.mark()).toBeUndefined();

    t.print('\x1b[?25h');
    await t.wait(300);
    t.sessions.removeSession(ID);
    t.sessions.addSession({ id: ID, name: 'One', cliType: 'copilot', processId: 2 });
    await t.wait(5_000);
    expect(t.mark()).toBeUndefined();
  });
});

describe('two watchers, one field', () => {
  it('leaves a start-up mark alone, and its end leaves nothing behind', async () => {
    const t = setup();
    t.startup.watch({ sessionId: ID, cliType: 'copilot' });
    t.print(codex178FolderTrust);
    await t.wait(5_000);
    expect(t.marks).toEqual(['startup-prompt']);
    t.print(`${CLEAR}${claudeIdleScreen}`);
    await t.wait(5_000);
    expect(t.marks).toEqual(['startup-prompt', undefined]);
  });

  it('gives way to a start-up mark that comes later', async () => {
    const t = await marked();
    t.startup.watch({ sessionId: ID, cliType: 'copilot' });
    t.print('\x1b[?25h');
    await t.wait(5_000);
    expect(t.marks).toEqual(['choice-prompt', 'startup-prompt']);
  });

  it("is not wiped by the start-up watcher's own clear", async () => {
    const t = setup();
    t.startup.watch({ sessionId: ID, cliType: 'copilot' });
    t.print(copilotCommandApproval);
    await t.wait(10);
    expect(t.mark()).toBe('startup-prompt');
    t.sessions.updateSession(ID, { blockedOn: 'choice-prompt' });
    t.startup.dispose();
    expect(t.mark()).toBe('choice-prompt');
  });
});
