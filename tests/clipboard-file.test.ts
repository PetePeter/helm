/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { clipboardFileInput } from '../renderer/artifacts/clipboard-file.js';

describe('clipboardFileInput', () => {
  it('preserves a supplied file name and exact binary bytes', async () => {
    const input = await clipboardFileInput(
      new Blob([new Uint8Array([0, 1, 255])], { type: 'application/octet-stream' }),
      'capture.dat',
    );

    expect(input).toEqual({
      filename: 'capture.dat',
      contentBase64: 'AAH/',
      contentType: 'application/octet-stream',
    });
  });
});
