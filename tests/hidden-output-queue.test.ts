import { describe, it, expect } from 'vitest';
import { HiddenOutputQueue, needsImmediateReply } from '../renderer/terminal/hidden-output-queue.js';

describe('HiddenOutputQueue', () => {
  it('drains chunks for a session in arrival order and empties it', () => {
    const q = new HiddenOutputQueue();
    q.push('s1', 'a');
    q.push('s2', 'x');
    q.push('s1', 'b');
    expect(q.drain('s1')).toBe('ab');
    expect(q.drain('s1')).toBe('');
    expect(q.drain('s2')).toBe('x');
  });

  it('drops the oldest whole chunks once over the cap, keeping the newest', () => {
    const q = new HiddenOutputQueue(5);
    q.push('s1', 'aaa');
    q.push('s1', 'bbb');
    q.push('s1', 'cc');
    expect(q.drain('s1')).toBe('bbbcc');
  });

  it('keeps a single chunk larger than the cap', () => {
    const q = new HiddenOutputQueue(2);
    q.push('s1', 'abcdef');
    expect(q.drain('s1')).toBe('abcdef');
  });

  it('delete discards pending output', () => {
    const q = new HiddenOutputQueue();
    q.push('s1', 'a');
    q.delete('s1');
    expect(q.drain('s1')).toBe('');
  });
});

describe('needsImmediateReply', () => {
  it.each([
    ['cursor position report', '\x1b[6n'],
    ['device status', 'x\x1b[5n'],
    ['primary device attributes', '\x1b[c'],
    ['secondary device attributes', '\x1b[>c'],
    ['private DSR', '\x1b[?6n'],
    ['OSC colour query', '\x1b]11;?\x07'],
  ])('detects %s', (_, chunk) => {
    expect(needsImmediateReply(chunk)).toBe(true);
  });

  it('ignores ordinary output and SGR sequences', () => {
    expect(needsImmediateReply('hello \x1b[31mred\x1b[0m\r\n\x1b[2J')).toBe(false);
  });
});
