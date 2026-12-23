/**
 * The preview height setting and its migration from the old on / selected-only /
 * off mode. A user who had previews off must not have them switched back on.
 */
import { describe, it, expect } from 'vitest';
import {
  resolveSessionPreviewLines,
} from '../renderer/session-preview-lines';

describe('resolveSessionPreviewLines', () => {

  it.each([
    ['off', 0],
    ['on', 3],
    ['selected-only', 3],
  ])('migrates the old mode %s to %s lines', (mode, lines) => {
    expect(resolveSessionPreviewLines({ sessionPreviewMode: mode })).toBe(lines);
  });
});
