import { describe, expect, it } from 'vitest';
import { KeyedMutex } from '../../src/session/keyed-mutex.js';

const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('KeyedMutex', () => {
  it('runs tasks of one key strictly one at a time, in call order', async () => {
    const mutex = new KeyedMutex();
    const log: string[] = [];
    const task = (name: string, ms: number) => mutex.run('repo', async () => { log.push(`${name}:start`); await tick(ms); log.push(`${name}:end`); });
    await Promise.all([task('a', 30), task('b', 5), task('c', 1)]);
    expect(log).toEqual(['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
  });

  it('lets different keys run side by side', async () => {
    const mutex = new KeyedMutex();
    const log: string[] = [];
    await Promise.all([
      mutex.run('one', async () => { log.push('one:start'); await tick(20); log.push('one:end'); }),
      mutex.run('two', async () => { log.push('two:start'); await tick(1); log.push('two:end'); }),
    ]);
    expect(log).toEqual(['one:start', 'two:start', 'two:end', 'one:end']);
  });

  it('keeps the queue moving when a task throws, and hands the error to its own caller only', async () => {
    const mutex = new KeyedMutex();
    const failing = mutex.run('k', async () => { throw new Error('boom'); });
    const next = mutex.run('k', async () => 'ran');
    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ran');
  });
});
