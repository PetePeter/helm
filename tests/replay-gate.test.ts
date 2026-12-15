import xtermHeadless from '@xterm/headless';
import { describe, expect, it } from 'vitest';
import { createReplayGate } from '../renderer/terminal/replay-gate';

const { Terminal } = xtermHeadless;

/** A real xterm parser: it answers terminal queries through onData exactly like the renderer's does. */
function setup() {
  const terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 24 });
  const gate = createReplayGate();
  const sentToPty: string[] = [];
  terminal.onData(gate.guard(data => sentToPty.push(data)));
  const write = (data: string) => new Promise<void>(resolve => terminal.write(data, resolve));
  const replay = (data: string) => new Promise<void>(resolve => gate.replay((text, done) => terminal.write(text, done), data, resolve));
  return { terminal, sentToPty, write, replay };
}

describe('replayed terminal queries', () => {
  it('are answered into the live CLI when written as ordinary output (the bug)', async () => {
    const t = setup();
    await t.write('history\x1b[6n');
    expect(t.sentToPty.some(reply => /^\x1b\[\d+;\d+R$/.test(reply))).toBe(true);
  });

  it('are NOT answered while a replay drains: a CLI must not receive answers to questions it asked minutes ago', async () => {
    const t = setup();
    await t.replay('old scrollback\x1b[6n\x1b[c\x1b]11;?\x07');
    expect(t.sentToPty).toEqual([]);
  });

  it('are answered again for live output written after the replay', async () => {
    const t = setup();
    await t.replay('old\x1b[6n');
    await t.write('fresh\x1b[6n');
    expect(t.sentToPty.some(reply => /^\x1b\[\d+;\d+R$/.test(reply))).toBe(true);
  });

  it('stay gated until the LAST of several overlapping replays has drained', async () => {
    const t = setup();
    const first = t.replay('a\x1b[6n');
    const second = t.replay('b\x1b[6n');
    await Promise.all([first, second]);
    expect(t.sentToPty).toEqual([]);
  });
});
