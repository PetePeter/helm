/**
 * The preview height setting and its migration from the old on / selected-only /
 * off mode. A user who had previews off must not have them switched back on.
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_SESSION_PREVIEW_LINES,
  SESSION_PREVIEW_LINE_OPTIONS,
  previewLinesLabel,
  resolveSessionPreviewLines,
} from '../renderer/session-preview-lines';

describe('resolveSessionPreviewLines', () => {
  it('defaults to 3 lines for a user who never chose', () => {
    expect(DEFAULT_SESSION_PREVIEW_LINES).toBe(3);
    expect(resolveSessionPreviewLines({})).toBe(3);
  });

  it.each([
    ['off', 0],
    ['on', 3],
    ['selected-only', 3],
  ])('migrates the old mode %s to %s lines', (mode, lines) => {
    expect(resolveSessionPreviewLines({ sessionPreviewMode: mode })).toBe(lines);
  });

  it('prefers a stored line count over a leftover old mode', () => {
    expect(resolveSessionPreviewLines({ sessionPreviewLines: 8, sessionPreviewMode: 'off' })).toBe(8);
    expect(resolveSessionPreviewLines({ sessionPreviewLines: 0, sessionPreviewMode: 'on' })).toBe(0);
  });

  it('accepts every offered option as stored', () => {
    for (const option of SESSION_PREVIEW_LINE_OPTIONS) {
      expect(resolveSessionPreviewLines({ sessionPreviewLines: option })).toBe(option);
    }
  });

  it.each([4, -1, 9, 2.5, '3', null, NaN])('ignores the unoffered stored value %s', (stored) => {
    expect(resolveSessionPreviewLines({ sessionPreviewLines: stored })).toBe(3);
    expect(resolveSessionPreviewLines({ sessionPreviewLines: stored, sessionPreviewMode: 'off' })).toBe(0);
  });

  it('ignores an unknown old mode', () => {
    expect(resolveSessionPreviewLines({ sessionPreviewMode: 'sometimes' })).toBe(3);
  });
});

describe('previewLinesLabel', () => {
  it('reads Off for zero and the count otherwise', () => {
    expect(SESSION_PREVIEW_LINE_OPTIONS.map(previewLinesLabel)).toEqual(['Off', '1', '2', '3', '5', '8']);
  });
});
