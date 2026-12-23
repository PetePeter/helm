import { describe, expect, it } from 'vitest';
import { TerminalReplayBuffer } from '../src/session/terminal-replay-buffer';

const lines = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `line ${from + i}\r\n`);

describe('TerminalReplayBuffer', () => {

  it('is bounded: past the cap the oldest output goes, never the newest', () => {
    const buffer = new TerminalReplayBuffer(10_000);
    for (const line of lines(5_000)) buffer.append('s', line);

    const replay = buffer.replay('s');
    expect(replay.length).toBeLessThanOrEqual(10_000 + 64);
    expect(replay.endsWith('line 4999\r\n')).toBe(true);
    expect(replay).not.toContain('line 0\r\n');
  });

  it('starts on a whole line after trimming, never in the middle of one', () => {
    const buffer = new TerminalReplayBuffer(1_000);
    for (const line of lines(500)) buffer.append('s', line);

    const first = buffer.replay('s').split('\r\n')[0]!;
    expect(first).toMatch(/^line \d+$/);
  });

  it('carries the modes the dropped head set, so a replay still enters the alternate screen', () => {
    const buffer = new TerminalReplayBuffer(2_000);
    buffer.append('s', '\x1b[?1049h\x1b[?2004h\x1b[?25l');
    for (const line of lines(1_000)) buffer.append('s', line);

    const replay = buffer.replay('s');
    expect(replay.startsWith('\x1b[?1049h')).toBe(true);
    expect(replay).toContain('\x1b[?25l');
    expect(replay).toContain('\x1b[?2004h');
  });

  it('keeps sessions apart and forgets a cleared one', () => {
    const buffer = new TerminalReplayBuffer();
    buffer.append('a', 'A\r\n');
    buffer.append('b', 'B\r\n');
    buffer.clear('a');
    expect(buffer.replay('a')).toBe('');
    expect(buffer.replay('b')).toBe('B\r\n');
    buffer.clearAll();
    expect(buffer.replay('b')).toBe('');
  });
});
