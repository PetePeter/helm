/**
 * A first prompt Codex dropped while it was starting (P-3141) is typed again, once, and only when it is
 * provably gone. Real PtyManager with its screen model and the real start-up delivery; the PTY is a fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PtyManager, type PtyProcess } from '../src/session/pty-manager.js';
import { promptSubmitSignal } from '../src/session/prompt-submit-signal.js';
import { scheduleSessionReloadPrompt } from '../src/session/session-reload-prompt.js';
import { unknownChoice } from './fixtures/startup-prompts.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const PROMPT = 'Work on plan P-1. Read it first, then send your parent a short design and wait for your turn.';
const screen = (composer: string, above = ''): string =>
  `\x1b[?2004h\x1b[2J\x1b[H${above}\r\n\r\n\u203a ${composer}\r\n\r\n  gpt-5 high \u00b7 X:\\repo`;

/** Starts a session whose first prompt goes out at once; `after` is what Codex shows once it was typed. */
async function start(after: string, options: { prompt?: string; hooked?: boolean; hook?: 'late submit' | 'other event'; provider?: string } = {}) {
  const prompt = options.prompt ?? PROMPT;
  const writes: string[] = [];
  let onData: ((data: string) => void) | undefined;
  const pty: PtyProcess = {
    pid: 1, write: data => { writes.push(data); }, resize: () => {}, kill: () => {},
    onData: cb => { onData = cb; }, onExit: () => {},
  };
  const manager = new PtyManager({ spawn: () => pty });
  manager.spawn({ sessionId: 'c1', rawCommand: 'codex', command: '', cols: 100, rows: 30 });
  writes.length = 0;
  onData!(screen(''));
  const cfg = { provider: options.provider ?? 'codex', submitSuffix: '\\r', initialPromptDelay: 0 };
  const session = { id: 'c1', name: 'c1', cliType: 'codex', hooked: options.hooked ?? true };
  scheduleSessionReloadPrompt({
    sessionId: 'c1', cliSessionName: 'n1', isResume: false, contextText: prompt, cfg: cfg as never,
    ptyManager: manager, sessionManager: { getSession: () => session } as never,
    configLoader: { getCliTypeEntry: () => cfg } as never,
  });
  await vi.advanceTimersByTimeAsync(3_000);
  onData!(after);
  if (options.hook === 'other event') promptSubmitSignal.observe('c1');
  if (options.hook === 'late submit') setTimeout(() => promptSubmitSignal.record('c1', Date.now()), 9_000);
  await vi.advanceTimersByTimeAsync(60_000);
  const typed = writes.join('');
  return { prompts: typed.split(prompt).length - 1, enters: writes.filter(data => data === '\r').length };
}

describe('a first prompt no submit hook confirmed', () => {
  beforeEach(() => { vi.useFakeTimers(); promptSubmitSignal.forget('c1'); });
  afterEach(() => { vi.useRealTimers(); promptSubmitSignal.forget('c1'); });

  it('is typed again exactly once when the input box is empty, although no hook ever comes', async () => {
    expect(await start(screen(''))).toEqual({ prompts: 2, enters: 2 });
  });

  it('is typed again when the empty input box shows its placeholder, drawn as Codex 0.178 draws it', async () => {
    const rule = '\u2500'.repeat(100);
    const empty = '\u001b[1m\u203a\u001b[22m \u001b[2mAsk Codex to do anything\u001b[22m';
    const idle = `\x1b[2J\x1b[H  >_ OpenAI Codex (v0.178.0)\r\n\r\n${rule}\r\n${empty}\r\n${rule}\r\n  ? for shortcuts`;
    expect(await start(idle)).toEqual({ prompts: 2, enters: 2 });
  });

  it('is typed again when only the rename before it got through', async () => {
    expect(await start(screen('', 'Session renamed to helm-n1'))).toEqual({ prompts: 2, enters: 2 });
  });

  it.each([
    ['the prompt', PROMPT],
    ['Codex\'s stand-in for a long paste', '[Pasted Content 2079 chars]'],
    ['a numbered stand-in', '[Pasted Content 2079 chars] #2'],
    ['some rows of a tall prompt', 'first, then send your parent\r\n  a short design and wait'],
  ])('gets only Enter while the input box holds %s', async (_name, held) => {
    expect(await start(screen(held))).toEqual({ prompts: 1, enters: 2 });
  });

  it('gets its Enter when it has paragraphs, in the box Codex 0.178 draws between two lines', async () => {
    const rule = '\u2500'.repeat(100);
    const box = `\x1b[?2004h\x1b[2J\x1b[H${rule}\r\n\u203a Work on P-1.\r\n\r\n  Then wait.\r\n${rule}\r\n  ? for shortcuts`;
    expect(await start(box, { prompt: 'Work on P-1.\n\nThen wait.' })).toEqual({ prompts: 1, enters: 2 });
  });

  it.each([
    ['a draft', 'hello'],
    ['a draft of two rows', 'hello there,\r\n  one more thing'],
    ['a draft that is also a word of the prompt', 'design'],
    ['a draft behind the paste stand-in', '[Pasted Content 2079 chars] hello'],
  ])('never submits what somebody else typed meanwhile: %s', async (_name, held) => {
    expect(await start(screen(held))).toEqual({ prompts: 1, enters: 1 });
  });

  it('is left alone when only its last characters arrived: Enter would start a turn about nothing', async () => {
    expect(await start(screen('r turn.'))).toEqual({ prompts: 1, enters: 1 });
  });

  it('is not typed again while Codex works, or once it stands in the conversation', async () => {
    expect((await start(screen('', '\u2022 Working (3s \u2022 esc to interrupt)'))).prompts).toBe(1);
    // Wrapped at another place than Helm typed it.
    expect((await start(screen('', `\u203a ${PROMPT.slice(0, 25)}\r\n  ${PROMPT.slice(25)}\r\n\r\n\u2022 Done.`))).prompts).toBe(1);
  });

  it('is not typed again when a hook shows that a turn began, or when hooks cannot tell', async () => {
    expect((await start(screen(''), { hook: 'late submit' }))).toEqual({ prompts: 1, enters: 1 });
    promptSubmitSignal.forget('c1');
    expect((await start(screen(''), { hook: 'other event' })).prompts).toBe(1);
    promptSubmitSignal.forget('c1');
    expect((await start(screen(''), { hooked: false })).prompts).toBe(1);
  });

  it('types nothing at all into a choice screen', async () => {
    expect(await start(`\x1b[2J\x1b[H${unknownChoice}`)).toEqual({ prompts: 1, enters: 1 });
  });

  it('never repeats the text for another CLI', async () => {
    expect((await start(screen(''), { provider: 'claude' })).prompts).toBe(1);
  });
});
