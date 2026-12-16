import { describe, expect, it } from 'vitest';
import { TerminalReplayBuffer } from '../src/session/terminal-replay-buffer';

const lines = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `line ${from + i}\r\n`);

describe('TerminalReplayBuffer', () => {
  it('replays exactly what was written, escape sequences and all', () => {
    const buffer = new TerminalReplayBuffer();
    buffer.append('s', '\x1b[31mred\x1b[0m\r\n');
    buffer.append('s', 'plain\r\n');
    expect(buffer.replay('s')).toBe('\x1b[31mred\x1b[0m\r\nplain\r\n');
  });

  it('keeps far more than the old 500-line tail, so scrollback survives a move', () => {
    const buffer = new TerminalReplayBuffer();
    for (const line of lines(12_000)) buffer.append('s', line);

    const replayed = buffer.replay('s').split('\r\n');
    expect(replayed).toContain('line 0');
    expect(replayed).toContain('line 11999');
    expect(replayed.filter(Boolean)).toHaveLength(12_000);
  });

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

  it('survives one chunk larger than the whole cap', () => {
    const buffer = new TerminalReplayBuffer(1_000);
    buffer.append('s', 'x'.repeat(50_000) + '\nend\r\n');
    const replay = buffer.replay('s');
    expect(replay.length).toBeLessThanOrEqual(1_000 + 64);
    expect(replay.endsWith('end\r\n')).toBe(true);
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

  it('adds no mode prefix while nothing has been dropped', () => {
    const buffer = new TerminalReplayBuffer();
    buffer.append('s', 'hello\r\n');
    expect(buffer.replay('s')).toBe('hello\r\n');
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

  it('reports its size so the total stays accountable', () => {
    const buffer = new TerminalReplayBuffer();
    buffer.append('a', '12345');
    buffer.append('b', '678');
    expect(buffer.size('a')).toBe(5);
    expect(buffer.totalSize()).toBe(8);
  });
});
