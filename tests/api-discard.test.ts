import { describe, expect, it } from 'vitest';
import { DiscardTable, lookupKey } from '../src/session/api/api-discard.js';

describe('lookupKey', () => {
  it('tells tools and paths apart, whatever order the arguments came in', () => {
    const key = lookupKey('Grep', { pattern: 'TODO', path: 'src' });
    expect(lookupKey('Grep', { path: 'src', pattern: 'TODO' })).toBe(key);
    expect(lookupKey('Grep', { pattern: 'TODO', path: 'tests' })).not.toBe(key);
    expect(lookupKey('Grep', { pattern: 'todo', path: 'src' })).not.toBe(key);
    // A space is part of a regular expression and of a glob.
    expect(lookupKey('Grep', { pattern: ' TODO', path: 'src' })).not.toBe(key);
    expect(lookupKey('Glob', { pattern: '*.ts ' })).not.toBe(lookupKey('Glob', { pattern: '*.ts' }));
    expect(lookupKey('Glob', { pattern: 'TODO', path: 'src' })).not.toBe(key);
  });
});

describe('DiscardTable', () => {
  /** A clock the test moves: local times of one day. */
  function setup() {
    let now = new Date(2026, 9, 14, 14, 2);
    const table = new DiscardTable(() => now);
    return { table, at: (hours: number, minutes: number) => { now = new Date(2026, 9, 14, hours, minutes); } };
  }

  it('refuses a repeat with the time it was discarded, as clock time and as age', () => {
    const { table, at } = setup();
    table.discard('k');
    at(14, 10);

    expect(table.reject('k')).toBe([
      'Not run: you discarded this lookup.',
      'First run and discarded: 14:02 (8 min ago)',
      'Now: 14:10. If things may have changed since, call again with "force": true.',
    ].join('\n'));
  });

  it('keeps the first discard time when the same lookup is discarded again', () => {
    const { table, at } = setup();
    table.discard('k');
    at(14, 30);
    table.discard('k');

    expect(table.reject('k')).toContain('First run and discarded: 14:02 (28 min ago)');
  });

  it('forgets a lookup once it is released, and everything once cleared', () => {
    const { table } = setup();
    table.discard('a');
    table.discard('b');
    table.discard('c');

    table.release('a');
    expect(table.reject('a')).toBeUndefined();
    expect(table.reject('b')).toBeDefined();

    table.clear();
    expect(table.reject('c')).toBeUndefined();
  });
});

