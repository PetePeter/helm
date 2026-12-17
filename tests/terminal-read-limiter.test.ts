import { describe, expect, it } from 'vitest';
import { TerminalReadLimiter } from '../src/mcp/terminal-read-limiter';

function limiter() {
  let t = 1_000_000;
  const l = new TerminalReadLimiter(300_000, () => t);
  return { l, advance: (ms: number) => { t += ms; } };
}

describe('TerminalReadLimiter', () => {
  it('refuses a second read of the same target inside 5 minutes, with seconds to retry', () => {
    const { l, advance } = limiter();
    l.take('fm', 'w1');
    advance(60_000);
    expect(() => l.take('fm', 'w1')).toThrow(/Busy polling is discouraged.*Retry in 240 seconds/);
  });

  it('allows the read again once the window has passed', () => {
    const { l, advance } = limiter();
    l.take('fm', 'w1');
    advance(300_000);
    expect(() => l.take('fm', 'w1')).not.toThrow();
  });

  it('keys on caller + target', () => {
    const { l } = limiter();
    l.take('fm', 'w1');
    expect(() => l.take('fm', 'w2')).not.toThrow();
    expect(() => l.take('sm', 'w1')).not.toThrow();
  });

  it('a refused read does not restart the window', () => {
    const { l, advance } = limiter();
    l.take('fm', 'w1');
    advance(200_000);
    expect(() => l.take('fm', 'w1')).toThrow();
    advance(100_000);
    expect(() => l.take('fm', 'w1')).not.toThrow();
  });

  it('a session younger than the window counts as starting up', () => {
    const { l, advance } = limiter();
    const created = 1_000_000;
    advance(60_000);
    expect(l.isStartup(created)).toBe(true);
    advance(240_000);
    expect(l.isStartup(created)).toBe(false);
    expect(l.isStartup(undefined)).toBe(false);
  });

  it('never limits the user on a paired phone', () => {
    const { l } = limiter();
    l.take('mobile:dev1', 'w1');
    expect(() => l.take('mobile:dev1', 'w1')).not.toThrow();
  });

  it('check alone records nothing: a read that then fails does not use up the window', () => {
    const { l } = limiter();
    l.check('fm', 'w1');
    expect(() => l.check('fm', 'w1')).not.toThrow();
  });

  it('never limits callers without a session (user UI, phone)', () => {
    const { l } = limiter();
    l.take(undefined, 'w1');
    expect(() => l.take(undefined, 'w1')).not.toThrow();
  });
});
