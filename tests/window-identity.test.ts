/**
 * Window identity parsing — the single authority for "which window am I?".
 *
 * Every window-scoped registry (plan-screen callbacks today, dock profiles next)
 * keys off this, so a half-formed identity would silently split state between
 * two keys that should be one.
 *
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import {
  parseWindowIdentity,
} from '../renderer/window-identity.js';

describe('parseWindowIdentity', () => {

  it('treats an empty query as the main window', () => {
    expect(parseWindowIdentity('')).toEqual({ kind: 'main' });
    expect(parseWindowIdentity('?')).toEqual({ kind: 'main' });
    expect(parseWindowIdentity('?foo=bar')).toEqual({ kind: 'main' });
  });

  // A pop-out with no target is not a pop-out: keying state on `planner:` with an
  // empty path would collide with every other pathless planner window.
  it('falls back to main when the identifying parameter is missing or blank', () => {
    expect(parseWindowIdentity('?grid=1')).toEqual({ kind: 'main' });
    expect(parseWindowIdentity('?grid=1&gridId=')).toEqual({ kind: 'main' });
    expect(parseWindowIdentity('?grid=1&gridId=%20%20')).toEqual({ kind: 'main' });
    expect(parseWindowIdentity('?grid=1&gridId=abc')).toEqual({ kind: 'main' });
    expect(parseWindowIdentity('?grid=1&gridId=0')).toEqual({ kind: 'main' });
    expect(parseWindowIdentity('?plannerPopOut=1')).toEqual({ kind: 'main' });
    expect(parseWindowIdentity('?plannerPopOut=1&dirPath=')).toEqual({ kind: 'main' });
  });

  // Both flags on one URL is malformed; the grid wins deterministically so
  // two windows can never disagree about the same URL.
  it('prefers the grid identity when both flags are present', () => {
    expect(parseWindowIdentity('?grid=1&gridId=2&plannerPopOut=1&dirPath=D'))
      .toEqual({ kind: 'grid', gridId: 2 });
  });
});
