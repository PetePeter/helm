import { describe, it, expect } from 'vitest';
import { HiddenOutputQueue } from '../renderer/terminal/hidden-output-queue.js';

describe('HiddenOutputQueue', () => {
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
});

