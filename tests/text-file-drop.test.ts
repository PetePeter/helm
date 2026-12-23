/**
 * text-file-drop — dropping a readable file must produce a readable artifact,
 * not a binary attachment card.
 *
 * Regression: .md and .txt files were filed as application/octet-stream (the
 * handler only special-cased image/*, and Chromium reports an empty blob.type
 * for .md), so the user got a metadata card with a dead link instead of their
 * document.
 */

import { describe, it, expect } from 'vitest';
import { isTextLikeFile, buildTextArtifact } from '../renderer/artifacts/text-file-drop.js';

describe('isTextLikeFile', () => {
  it('accepts markdown and plain text by extension, even with no mime type', () => {
    // Chromium reports '' for .md, which is exactly how this bug arose.
    expect(isTextLikeFile('notes.md', '')).toBe(true);
    expect(isTextLikeFile('notes.txt', 'application/octet-stream')).toBe(true);
  });
});

describe('buildTextArtifact', () => {

  it('never lets file content escape its fence', () => {
    // A file containing ``` would otherwise close the fence early and let its
    // remainder render as app markdown.
    const draft = buildTextArtifact('evil.txt', 'before\n```\nafter');
    expect(draft.content.startsWith('````')).toBe(true);
    expect(draft.content.endsWith('````')).toBe(true);
  });
});
