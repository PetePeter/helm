/**
 * toolGlobMatch unit tests — pure function, `*` is the only wildcard,
 * full-string anchored, all other regex metacharacters are literal.
 */

import { describe, it, expect } from 'vitest';
import { toolGlobMatch } from '../src/utils/glob-matcher.js';

describe('toolGlobMatch', () => {
  it('G3 anchored: session_* does NOT match x_session_send', () => {
    expect(toolGlobMatch('session_*', 'x_session_send')).toBe(false);
  });

  it('G5 regex metacharacters in the pattern are literal, not regex', () => {
    // `.` must be literal — `a.b` matches only the literal "a.b", not "axb".
    expect(toolGlobMatch('a.b', 'a.b')).toBe(true);
    expect(toolGlobMatch('a.b', 'axb')).toBe(false);
    // `+ ( ) [ ]` etc. are literal too.
    expect(toolGlobMatch('a+b(c)', 'a+b(c)')).toBe(true);
    expect(toolGlobMatch('a+b(c)', 'aaab(c)')).toBe(false);
  });

  it('G6 empty pattern matches only the empty string', () => {
    expect(toolGlobMatch('', '')).toBe(true);
    expect(toolGlobMatch('', 'x')).toBe(false);
  });

  it('G7 multiple stars and mid-pattern star', () => {
    expect(toolGlobMatch('*get*', 'artifact_get_thing')).toBe(true);
    expect(toolGlobMatch('session_*_text', 'session_send_text')).toBe(true);
    expect(toolGlobMatch('session_*_text', 'session_send_input')).toBe(false);
  });

  it('G9 pathological multi-star pattern returns false without catastrophic backtracking', () => {
    // Under the old `*`→`.*` regex this ReDoS'd; the linear matcher returns
    // quickly. Correctness assertion is the guard (no timing flake).
    const evil = 'a*a*a*a*a*b';
    const long = 'a'.repeat(64); // ends in 'a', never the required 'b'
    expect(toolGlobMatch(evil, long)).toBe(false);
  });
});
